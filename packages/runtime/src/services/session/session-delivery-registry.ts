import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import {
  countUnsettledRecords,
  createDelivery,
  createDiskDeliveryStore,
  DELIVERY_RECORDS_DIRNAME,
  DeliveryReclaimError,
  deliveryRecordsFileName,
  DiskStoreReadError,
  type CustomPayload,
  type DeliveryEntriesFull,
  type DeliveryEntriesProjection,
  type DeliveryEntry,
  type DeliveryEntryStatus,
  type DeliveryHandleV2,
  type DeliveryIntent,
  type DeliveryLane,
  type DeliveryMessage,
  type DeliveryMeta,
  type DiskDeliveryStore,
  type DiskStoreLoadAllResult,
  type OutboxIntent,
  type OutboxMessage,
  type OutboxState,
  type OutboxStorage,
  createEmptyOutboxState,
  markAttempted,
  markLastError,
  markDeliveredSlot,
  removePending,
  takeStartupPlan,
  upsertPending,
  factsFromOutboxMessage,
  resendFacts,
  retryAcceptedFacts,
} from '@zhushanwen/session-delivery'
import { isRegularFileSync, specialFileKindOf } from '@zhushanwen/extension-protocol/fs-guard'
import type { Segment } from '@taiji/shared'
import {
  MESSAGE_ID_UUID_SEGMENT,
  appendMessageMarker,
  extractLastMessageId,
  isActiveTurnPhase,
  isMessageId,
} from '@taiji/shared'
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import { getDataDir } from '@taiji/shared/paths'
import type { IPiEngine } from '../ports/pi-engine.js'
import type { IManagedSessionView } from './types.js'
import { isGeneratingTurn } from './types.js'
import { LateBoundSkillSource, SkillInjector } from './skill-injector.js'
import { publishSkillNotices } from './skill-notice-publisher.js'
import type { IMessageBus } from '../message-bus/message-bus.js'
import { applySessionOccupancyTransition, userStoppedGate } from './event-interpreter.js'
import { piContentText } from '../../infra/pi/pi-protocol.js'
import type { InputDisposition } from '../../infra/pi/pi-protocol.js'
import { classifyPromptRejection, type PromptRejectionReason } from '../../infra/pi/pi-rejection.js'
import { createOutboxPresenceProbe } from './outbox-store.js'
import { attachSegmentsSidecar } from './attachment-store.js'

export interface SessionDeliveryDeps {
  getSession(sessionId: string): IManagedSessionView | undefined
  ensureActive(sessionId: string): Promise<IPiEngine>
  subscribeAgentSettled(cb: (sessionId: string) => void): () => void
  recordWorkspace(cwd: string): void
  getMessageBus(): IMessageBus | null
  getWatermark?(sessionId: string): number | undefined
  notifySummaryUpsert?(sessionId: string): void
  createDeliveryStore?(sessionId: string): DiskDeliveryStore | undefined
  outboxStore: OutboxStorage
  onSettledMessage?: (sessionId: string, msg: DeliveryMessage, outcome: 'delivered' | 'rejected') => void
  /** checked 路径投递失败桥（此层持有 deliveryId；artifact 评论域回执来源）。 */
  onDeliveryRejected?: (sessionId: string, deliveryId: string, reason: string) => void
  onDispatchAccepted?: (sessionId: string, msg: DeliveryMessage) => void
  isSessionArchived?: (sessionId: string) => boolean
  archiveTarget?: (sessionId: string) => Promise<void>
  /**
   * Host Bridge 直发端口（C1 命令式控制；生产 = ProcessManager.callPiBridge）：custom
   * 投递经 session.inject_custom_message 反向方法。未 READY → {ok:false}（走旧内部命令
   * 链）；已发帧后失败 throw（明确失败，不回退重发——禁止双发）。
   */
  callPiBridge?(
    sessionId: string,
    method: string,
    params?: unknown,
  ): Promise<{ ok: true; value: unknown } | { ok: false }>
}

// ── 磁盘投递记录生产装配（组合根唯一调用点；波 4 §3.8 文本行） ──────────────

// 磁盘投递记录目录段 / 文件名实现在 session-delivery 单源（DELIVERY_RECORDS_DIRNAME /
// deliveryRecordsFileName，见上方 import）：`<getDataDir()>/delivery-records/` 是跨进程磁盘
// 契约——扩展宿主 close 计数端口读同一目录，字面量镜像会在对拍外漂移（[DR-9] 装配方
// 同步采用文件名单源，转义公式不再本文件手拼）。旧目录名
//（v13.1 B 档改名前的历史形态；启动 rename 的一次性迁移源）仍是本装配层私有的迁移细节。
const LEGACY_DELIVERY_OUTBOX_DIRNAME = 'delivery-outbox'

// [C05-3] 非常规文件（FIFO/socket/device）不打开不挂起：读路径 lstat 前置检查（含
// legacyFile 前置层），命中即改用 fail-visible 非阻塞替身 store（读 = 全量读显式分型上抛
// [DR-7]、写 = 显式失败携带文件形态与恢复动作），投递流程对该 target 可见降级，不阻塞
// 全局（readFileSync 打开 FIFO 会永久挂起且无墙钟可依，ADR-0190——唯一防线 = 打开前
// lstat）。判别与形态名词词表 = extension-protocol fs-guard 单源（[DR-9] 三份同构 helper
// 收敛，本文件不再自持）。

function createNonBlockingDeliveryStoreStub(path: string, kind: string): DiskDeliveryStore {
  const detail = `delivery records path is not a regular file (${kind}): ${path}; 恢复动作：移除或替换该 ${kind} 后重启会话进程`
  console.warn(`[session-delivery] ${detail}`)
  const refuse = (op: string): Error => new Error(`${op} refused: ${detail}`)
  return {
    persist() {
      throw refuse('persist')
    },
    ack() {
      throw refuse('ack')
    },
    loadUndelivered: () => [],
    loadAll(): DiskStoreLoadAllResult {
      throw new DiskStoreReadError(path, new Error(`non-regular file (${kind})`))
    },
    loadTerminalIds: () => [],
    hasTerminal: () => false,
    recordFileInfo: { file: path, fs: { existsSync, mkdirSync, readFileSync, appendFileSync } },
  }
}

export function createDiskDeliveryStoreForSession(sessionId: string): DiskDeliveryStore {
  const dataDir = getDataDir()
  const dir = join(dataDir, DELIVERY_RECORDS_DIRNAME)
  const legacyDir = join(dataDir, LEGACY_DELIVERY_OUTBOX_DIRNAME)
  if (existsSync(legacyDir) && !existsSync(dir)) {
    try {
      renameSync(legacyDir, dir)
      console.warn('[session-delivery] legacy delivery-outbox/ renamed to delivery-records/, sid=', sessionId)
    } catch (e) {
      // rename 失败（跨设备等）不阻断装配：旧目录原样保留，记录经下面 legacyFile 只读兼容层
      // 继续可读（不静默丢历史记录，避免已送达承诺重投）。
      console.warn('[session-delivery] legacy delivery-outbox/ rename failed (kept as read-only legacy), sid=', sessionId, e)
    }
  }
  const fileName = deliveryRecordsFileName(sessionId) // [DR-9] 文件名单源（跨进程磁盘契约，不再手拼转义公式）
  const mainFile = join(dir, fileName)
  const legacyRaw = existsSync(legacyDir) ? join(legacyDir, fileName) : undefined
  if (existsSync(mainFile) && !isRegularFileSync(mainFile)) return createNonBlockingDeliveryStoreStub(mainFile, specialFileKindOf(mainFile)) // [C05-3] FIFO lstat 前置门（删则 readFileSync 挂死无墙钟）
  const legacyNonRegular =
    legacyRaw !== undefined && existsSync(legacyRaw) && !isRegularFileSync(legacyRaw)
  if (legacyNonRegular) {
    console.warn(
      `[session-delivery] legacy delivery records path is not a regular file (${specialFileKindOf(legacyRaw as string)}): ${legacyRaw as string} — legacy layer skipped（恢复动作：移除该非常规文件后重启会话进程）`,
    )
  }
  const legacyFile = legacyNonRegular ? undefined : legacyRaw
  return createDiskDeliveryStore({
    fs: { existsSync, mkdirSync, readFileSync, appendFileSync },
    dir,
    file: join(dir, fileName),
    ...(legacyFile === undefined ? {} : { legacyFile }),
    log: (message, err) => console.warn(message, 'sid=', sessionId, err ?? ''),
  })
}

/** 提交入参（delivery.submit / message.send 适配器共用） */
export interface DeliverySubmitInput {
  content: string
  images?: Array<{ data: string; mimeType: string }>
  /** 合法形态（裸 uuid 或 legacy u-<uuid>）沿用为领域 messageId；缺省/非法则 runtime 签发。 */
  clientUuid?: string
  intent?: DeliveryIntent
}

export interface DeliverySubmitResult {
  messageId: string
  clientUuid: string
  state: DeliveryEntryStatus
  lane: DeliveryLane
  isCommand?: boolean
}

/** 单条撤销结果（delivery.cancel reply 的 runtime 侧形状） */
export interface DeliveryCancelOutcome {
  cancelled: boolean
  content?: string
  segments?: Segment[]
  reason?: string
  persistFailed?: true
}

/** 条目取回结果（delivery.peek reply 的 runtime 侧形状，chat-flow-consistency D6） */
export interface DeliveryPeekOutcome {
  found: boolean
  content?: string
  segments?: Segment[]
}

export type DeliveryEditOutcome = { edited: true } | { edited: false; reason: 'delivered' | 'unconfirmed' | 'cancelled' | 'not-found' | 'busy' | 'persist-failed' }

/** 编辑入参（delivery.edit request 的 runtime 侧形状） */
export interface DeliveryEditInput {
  content: string
  segments?: Segment[]
}

/** [v13.1 D1] close 忙时拒绝提示（与 subagent-core CLOSE_BUSY_HINT 同字面——api §2）。 */
const CLOSE_BUSY_HINT = 'wait for execution to settle, or force:true'

export interface DeliveryLocateKey {
  /** 会话记录条目 id（pi jsonl entry.id，直接定位 landed 层）。 */
  entryId?: string
  deliveryId?: string
  content?: string
}

export type DeliveryLocateOutcome =
  | { layer: 'landed'; entryId: string; content: string; role?: string }
  | { layer: 'pending'; deliveryId: string; content: string }

/**
 * [v13.1 E档] 会话记录读取失败（locateEntry 的 fail-visible 分型）：判层依赖「会话记录
 * 里有没有」，读失败时落 pending 会误撤已落定消息、落 null 会谎报 no-target——显式抛出
 * 由调用方映射 nav-failed（可重试）。
 */
export class DeliveryTranscriptReadError extends Error {
  constructor(
    public readonly sessionId: string,
    cause: unknown,
  ) {
    super(`transcript read failed for locate (sid=${sessionId}): ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'DeliveryTranscriptReadError'
  }
}

export class DeliveryLocateAmbiguousError extends Error {
  constructor(
    public readonly sessionId: string,
    public readonly matchedIds: string[],
  ) {
    super(`content locate matched ${matchedIds.length} pending promises (sid=${sessionId}): ${matchedIds.join(',')}`)
    this.name = 'DeliveryLocateAmbiguousError'
  }
}

export interface QueuedRevokeOutcome {
  revoked: boolean
  content?: string
  reason?: 'busy' | 'persist-failed'
}

export interface QueuedEditOutcome {
  edited: boolean
  rev?: number
  reason?: string
}

/** [v13.1 D1] 目标关闭回执（closeTarget；语义见接口注释）。 */
export interface CloseTargetResult {
  closed: boolean
  running?: true
  hint?: string
  pending?: number
}

export type ReconcileTrigger =
  | 'agent-settled'
  | 'compaction-end'
  | 'abort-idle'
  | 'pi-restored'

/** 注册表对外接口（SessionManagerHandler / MessageDispatcher / transport u3a 经此消费投递能力） */
export interface SessionDeliveryRegistry {
  /** 同 sessionId 复用同一 handle（单例约束） */
  getOrCreateDelivery(sessionId: string): DeliveryHandleV2
  getDelivery(sessionId: string): DeliveryHandleV2 | undefined
  submit(sessionId: string, input: DeliverySubmitInput): DeliverySubmitResult
  attachSegments(sessionId: string, clientUuid: string, segments: readonly Segment[]): void
  cancel(sessionId: string, clientUuid: string): Promise<DeliveryCancelOutcome>
  peek(sessionId: string, clientUuid: string): DeliveryPeekOutcome | undefined
  edit(sessionId: string, clientUuid: string, input: DeliveryEditInput): Promise<DeliveryEditOutcome>
  drain(sessionId: string): Array<{ clientUuid: string; content: string; segments?: Segment[] }>
  entries(sessionId: string): DeliveryEntriesFull | undefined
  /**
   * 队列区帧数据源（session.delivery topic 唯一取数口）：outbox pending 全量 ∪ 内核
   * active（按 messageId 去重，attempted/lastError 以 outbox 记录为准）+ delivered 窗口。
   * 覆盖 flushOutbox 在 deferredVerify 窗跳过发送的已受理记录（内核 active 不含它们）。
   */
  deliveryProjection(sessionId: string): DeliveryEntriesProjection | undefined
  onRuntimeCreated?(cb: (sessionId: string) => void): () => void
  piQueueDepth(sessionId: string): number
  sendDirect(sessionId: string, content: string, meta?: DeliveryMeta): Promise<void>
  hasDeliveryActivity(sessionId: string): boolean
  reconcile(sessionId: string, trigger: ReconcileTrigger): Promise<void>
  /**
   * 触发 outbox flush 并等「本次 flush 链」落定（实际出站受理/拒收 + deferred 启动校验重查链）。
   * 内部调用方（提交/事件边沿）忽略返回值，行为与旧 fire-and-forget 一致；测试用它替代固定等待。
   */
  flushOutbox(sessionId: string): Promise<void>
  verifyOutboxOnStartup(sessionId: string): Promise<void>
  countUnsettled(sessionId: string): number | undefined
  closeTarget(sessionId: string, opts?: { force?: boolean }): Promise<CloseTargetResult>
  locateEntry(sessionId: string, key: DeliveryLocateKey): Promise<DeliveryLocateOutcome | null>
  revokeQueued(sessionId: string, deliveryId: string): Promise<QueuedRevokeOutcome>
  editQueued(sessionId: string, deliveryId: string, content: string): Promise<QueuedEditOutcome>
  onPiDisconnected(sessionId: string): void
  beginRevokeHold(sessionId: string): boolean
  endRevokeHold(sessionId: string): void
  notifyHoldRelease(sessionId: string): void
  /** 丢弃单 session 队列（session 删除等场景） */
  dispose(sessionId: string): void
  disposeAll(): void
}

// ── 常量与纯工具 ─────────────────────────────────────────────

const DELIVERY_MESSAGE_ID_META_KEY = 'deliveryMessageId'

function textDeliveryIdOf(msg: DeliveryMessage): string | undefined {
  const raw = msg.meta?.[DELIVERY_MESSAGE_ID_META_KEY]
  return typeof raw === 'string' && isMessageId(raw) ? raw : undefined
}

function failureLogPreview(msg: DeliveryMessage): string {
  const text = msg.payload.kind === 'text' ? msg.payload.content : ''
  return `len=${text.length} id=${textDeliveryIdOf(msg) ?? 'unknown'}`
}

function customDeliveryIdOf(details: unknown): string | undefined {
  if (typeof details !== 'object' || details === null) return undefined
  const d = details as { kind?: unknown; deliveryId?: unknown }
  if (d.kind !== 'agent-cross-session-send') return undefined
  return typeof d.deliveryId === 'string' && d.deliveryId !== '' ? d.deliveryId : undefined
}

// 严格小写（无 i 旗标，与 shared isMessageId 同口径）：大写形态会被 isMessageId / 末标记提取 /
// outbox 形状门拒收，接受它只会与 bareMarkerId（只剥小写 u-）失配。
const DELIVERY_CLIENT_ID_RE = new RegExp(`^(?:u-)?${MESSAGE_ID_UUID_SEGMENT}$`)

export function isDeliveryClientId(value: unknown): value is string {
  return typeof value === 'string' && DELIVERY_CLIENT_ID_RE.test(value)
}

/** 协议层 clientUuid 前缀（renderer 乐观气泡 id 形态 `u-<uuid>`；裸标记取其后段）。 */
const CLIENT_UUID_PREFIX = 'u-'

export function bareMarkerId(id: string): string {
  return id.startsWith(CLIENT_UUID_PREFIX) ? id.slice(CLIENT_UUID_PREFIX.length) : id
}

function laneOf(view: IManagedSessionView | undefined): DeliveryLane {
  if (view?.occupancy?.compacting === true || view?.occupancy?.handingOff === true) return 'queued'
  return isActiveTurnPhase(view?.occupancy?.turn ?? 'idle') ? 'steer' : 'direct'
}

/** 撤回成功应答（segments 在场才带 key）。 */
function recalledOutcomeOf(record: OutboxMessage): DeliveryCancelOutcome {
  return {
    cancelled: true,
    content: record.content,
    ...(record.segments !== undefined && record.segments.length > 0 ? { segments: record.segments as Segment[] } : {}),
  }
}

/** 未入 pi 队列判定（本地直删路径）：从未交 pi / 明确失败 / 内核条目在册但未投递。
 * attempted 一旦 true 单调不回退，故「不在通道」看内核活跃条目的当前态。 */
function isLocallyRecallable(record: OutboxMessage, liveEntry: DeliveryEntry | undefined): boolean {
  const notInChannel = liveEntry !== undefined && liveEntry.attempted !== true
  return record.attempted !== true || record.lastError !== undefined || notInChannel
}

/** pi 队列快照命中判定：快照在场且不含目标 = 不在队（不清队列——clear_queue 会连带清掉
 * 其它排队文本与 extension 直注的 custom 消息且无法回注）。 */
function isSnapshotMissingTarget(queueTexts: string[] | undefined, id: string): boolean {
  return queueTexts !== undefined && !queueTexts.some((t) => extractLastMessageId(t) === id)
}

/** clear_queue 全收文本中是否命中目标（末 message id 匹配）。 */
function clearedTextsRecallTarget(cleared: { steering: string[]; followUp: string[] }, id: string): boolean {
  return [...cleared.steering, ...cleared.followUp].some((t) => typeof t === 'string' && extractLastMessageId(t) === id)
}

function toStreamingBehavior(intent: DeliveryIntent): 'steer' | 'followUp' {
  return intent === 'interrupt-at-turn-boundary' ? 'steer' : 'followUp'
}

function deliveryIntentOf(intent: OutboxIntent): DeliveryIntent {
  return intent === 'followUp' ? 'after-run' : 'interrupt-at-turn-boundary'
}

function imagesOfRecord(record: OutboxMessage): Array<{ data: string; mimeType: string }> {
  // 显式字段优先；存量记录 meta.images 只读兼容回落
  const raw = record.images !== undefined ? record.images : record.meta?.['images']
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (i): i is { data: string; mimeType: string } =>
      typeof i === 'object' &&
      i !== null &&
      typeof (i as { data?: unknown }).data === 'string' &&
      typeof (i as { mimeType?: unknown }).mimeType === 'string',
  )
}

function errorMessageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e ?? '')
}

function buildOutboxSend(msg: OutboxMessage): { message: DeliveryMessage; opts: { id: string; lane: DeliveryLane; receiptAnchor: 'marker' } } {
  const images = imagesOfRecord(msg)
  return {
    message: {
      payload: {
        kind: 'text',
        content: msg.content,
        ...(images.length > 0 ? { images } : {}),
      },
      intent: deliveryIntentOf(msg.intent),
      meta: { [DELIVERY_MESSAGE_ID_META_KEY]: msg.messageId },
    },
    opts: { id: msg.messageId, lane: 'direct', receiptAnchor: 'marker' },
  }
}

function sortPending(state: OutboxState): OutboxMessage[] {
  return [...state.pending].sort((a, b) => a.createdAt - b.createdAt)
}

interface RegistryRuntimeState {
  sessionId: string
  client?: IPiEngine
  unsubClient?: () => void
  unsubSettled?: () => void
  /** pi 队列文本快照（queue_update 帧；cancel 前置判据：目标末标记不在队即不调 clear_queue）。 */
  queueTexts?: string[]
  revoking: boolean
  deferredVerify: boolean
  verifying: boolean
  disposed: boolean
  /**
   * 本 session 在途出站链（port.send 返回的 Promise 的收敛副本，永不 reject）——
   * flushOutbox 的可 await 等待源（受理回执触发的后续 pump 也经此追踪）。
   */
  pendingSends: Set<Promise<void>>
}

interface SessionRuntime extends RegistryRuntimeState {
  handle: DeliveryHandleV2
}

export function createSessionDeliveryRegistry(
  deps: SessionDeliveryDeps,
  injector: SkillInjector = new SkillInjector(new LateBoundSkillSource()),
): SessionDeliveryRegistry {
  const runtimes = new Map<string, SessionRuntime>()
  const runtimeCreatedListeners = new Set<(sessionId: string) => void>()
  const closeDisconnectHandlers = new Set<(sessionId: string) => void>()

  function warn(...args: unknown[]): void {
    console.warn('[session-delivery]', ...args)
  }

  function viewOf(sessionId: string): IManagedSessionView | undefined {
    return deps.getSession(sessionId)
  }

  function queuePrimitive(client: IPiEngine | undefined): { clearQueue(): Promise<{ steering: string[]; followUp: string[] }> } | null {
    if (!client) return null
    const candidate = client as Partial<{ clearQueue(): Promise<{ steering: string[]; followUp: string[] }> }>
    return typeof candidate.clearQueue === 'function'
      ? (candidate as { clearQueue(): Promise<{ steering: string[]; followUp: string[] }> })
      : null
  }

  /**
   * outbox 写盘单点。约定：**跨 await 的调用方必须先 fresh load**（`deps.outboxStore.load(sessionId)`）
   * 再用新快照构造 next —— 用 await 前快照整写回会抹掉在途期间的并发 submit / 送达确认。
   */
  function applyOutbox(sessionId: string, prev: OutboxState, next: OutboxState): void {
    if (JSON.stringify(prev) === JSON.stringify(next)) return
    deps.outboxStore.save(sessionId, next)
  }

  function markOutboxAttempted(sessionId: string, messageId: string): void {
    const prev = deps.outboxStore.load(sessionId)
    applyOutbox(sessionId, prev, markAttempted(prev, messageId))
  }

  function markOutboxFailed(sessionId: string, messageId: string, lastError: string): void {
    const prev = deps.outboxStore.load(sessionId)
    applyOutbox(sessionId, prev, markLastError(prev, messageId, lastError))
  }

  function markDispatchingIfIdle(sessionId: string): void {
    const view = viewOf(sessionId)
    if (view && (view.occupancy?.turn ?? 'idle') === 'idle') {
      applySessionOccupancyTransition(view, deps.getMessageBus(), 'dispatching')
    }
  }

  function settleDispatching(sessionId: string, to: 'reject-other' | 'idle'): void {
    const view = viewOf(sessionId)
    if (view && (view.occupancy?.turn ?? 'idle') === 'dispatching') {
      applySessionOccupancyTransition(view, deps.getMessageBus(), to)
    }
  }

  function markSessionActive(sessionId: string): void {
    const view = viewOf(sessionId)
    if (!view) return
    view.lastActiveAt = Date.now()
    try {
      deps.recordWorkspace(view.cwd)
    } catch (e) {
      warn('workspace.record failed (non-blocking), sid=', sessionId, e)
    }
  }

  function notifySummaryUpsertSafe(sessionId: string): void {
    try {
      deps.notifySummaryUpsert?.(sessionId)
    } catch (e) {
      warn('notifySummaryUpsert failed (non-blocking), sid=', sessionId, e)
    }
  }

  function anchorDispatchAccepted(sessionId: string, envelope: DeliveryMessage | undefined): void {
    if (envelope === undefined) return
    try {
      deps.onDispatchAccepted?.(sessionId, envelope)
    } catch (e) {
      warn('onDispatchAccepted callback failed (non-blocking), sid=', sessionId, e)
    }
  }

  function classifyBusyRejection(e: unknown): PromptRejectionReason | null {
    return classifyPromptRejection(errorMessageOf(e))
  }

  function readActivePiEntriesOf(rt: SessionRuntime): () => Promise<{ entries: readonly unknown[] } | undefined> {
    return async () => {
      const client = rt.client
      if (!client) return undefined
      try {
        const msg = (await client.getEntries()) as { data?: { entries?: unknown } }
        const entries = msg.data?.entries
        return Array.isArray(entries) ? { entries } : undefined
      } catch {
        return undefined
      }
    }
  }

  function confirmHandledOf(sessionId: string, messageId: string): void {
    const rt = runtimes.get(sessionId)
    if (!rt || rt.disposed) return
    const prev = deps.outboxStore.load(sessionId)
    applyOutbox(sessionId, prev, removePending(prev, messageId))
    rt.handle.confirmDelivered(messageId)
    settleDispatching(sessionId, 'idle')
  }

  function confirmByMessageEnd(
    sessionId: string,
    message: { role?: unknown; content?: unknown; customType?: unknown; details?: unknown } | undefined,
  ): void {
    if (!message) return
    const rt = runtimes.get(sessionId)
    if (!rt || rt.disposed) return
    if (message.role === 'custom' && message.customType === SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE) {
      const detailsId = customDeliveryIdOf(message.details)
      if (detailsId !== undefined) rt.handle.confirmDeliveredByProof(bareMarkerId(detailsId))
      return
    }
    if (message.role !== 'user') return
    const id = extractLastMessageId(piContentText(message.content))
    if (id === null || !isMessageId(id)) return
    const prev = deps.outboxStore.load(sessionId)
    if (!prev.pending.some((m) => m.messageId === id)) return
    applyOutbox(sessionId, prev, markDeliveredSlot(prev, id))
    rt.handle.confirmDelivered(id)
  }

  function watchClient(sessionId: string, state: RegistryRuntimeState, client: IPiEngine): void {
    if (state.client === client && state.unsubClient) return
    state.unsubClient?.()
    const changed = state.client !== undefined && state.client !== client
    state.client = client
    if (typeof client.onEvent !== 'function') {
      state.unsubClient = undefined
      return
    }
    state.unsubClient = client.onEvent((event) => {
      const e = event as {
        type?: unknown
        message?: { role?: unknown; content?: unknown; customType?: unknown; details?: unknown }
        steering?: unknown
        followUp?: unknown
      }
      if (e.type === 'message_end') {
        confirmByMessageEnd(sessionId, e.message)
      } else if (e.type === 'compaction_end') {
        void flushOutboxOf(sessionId)
        runtimes.get(sessionId)?.handle.flush()
      } else if (e.type === 'queue_update') {
        // pi 队列文本快照（cancel 前置判据输入；事件未到时保持 undefined → 回落 clearQueue 判定）
        const strings = (v: unknown): string[] =>
          Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string') : []
        state.queueTexts = [...strings(e.steering), ...strings(e.followUp)]
      }
    })
    if (changed) {
      // 句柄换代 = 旧 pi 队列快照作废（陈旧 queueTexts 会让 cancel 前置判据误判「不在队」）
      state.queueTexts = undefined
      warn('pi handle changed (respawned) — outbox startup verify, sid=', sessionId)
      void verifyOutboxOnStartupOf(sessionId)
    }
  }

  // ── 出站交接（port.send 的实现侧） ────────────────────────────────────────

  /**
   * 出站条目在册检查（取消在途窗口封口）：cancelEntryOf 对未 attempted 条目直接删
   * outbox + 内核 cancel（条目离场）；在途 sendTextOutbound 每个 await 之后按同一
   * 事实源（内核 active 条目集）重查，已撤销则直接返回不再出站。
   */
  function isLiveDeliveryEntry(sessionId: string, messageId: string | undefined): boolean {
    if (messageId === undefined) return true
    const rt = runtimes.get(sessionId)
    return rt !== undefined && rt.handle.entriesFull().active.some((e) => e.id === messageId)
  }

  async function sendTextOutbound(
    sessionId: string,
    state: RegistryRuntimeState,
    msg: DeliveryMessage,
    payload: { content: string; images?: Array<{ data: string; mimeType: string }> },
    intent: DeliveryIntent,
  ): Promise<{ accepted: true } | { accepted: false; deferred: 'compaction-wait' }> {
    const behavior = toStreamingBehavior(intent)
    const messageId = textDeliveryIdOf(msg)
    userStoppedGate.consumeForExplicitDelivery(sessionId)
    const client = await deps.ensureActive(sessionId)
    if (!isLiveDeliveryEntry(sessionId, messageId)) return { accepted: true }
    watchClient(sessionId, state, client)
    const injection = await injector.inject(client, payload.content, deps.getSession(sessionId)?.cwd)
    if (!isLiveDeliveryEntry(sessionId, messageId)) return { accepted: true }
    const outboundText = messageId !== undefined ? appendMessageMarker(injection.text, messageId) : injection.text
    markDispatchingIfIdle(sessionId)
    const disposition = await promptOutboundWithCancelGate(sessionId, client, outboundText, payload, behavior, messageId)
    if (disposition.cancelledWindow) return { accepted: true }
    if (disposition.deferred) return { accepted: false, deferred: 'compaction-wait' }
    if (disposition.threw) throw disposition.threw
    anchorDispatchAccepted(sessionId, msg)
    if (messageId !== undefined) {
      markOutboxAttempted(sessionId, messageId)
      if (disposition.disposition === 'handled') confirmHandledOf(sessionId, messageId)
    }
    publishSkillNotices(deps.getMessageBus(), sessionId, outboundText, injection.notices, deps.getWatermark?.(sessionId), messageId ?? undefined)
    markSessionActive(sessionId)
    notifySummaryUpsertSafe(sessionId)
    return { accepted: true }
  }

  /**
   * prompt 段拆出（sendTextOutbound 圈复杂度达标，metrics-gate maxCyclomatic=15）：
   * ①prompt 在途 ②busy 拒绝分流 ③失败留痕三支的判定封装；行为与拆分前逐句等价
   * （含每个 await 后的取消在途窗口重查）。
   */
  async function promptOutboundWithCancelGate(
    sessionId: string,
    client: ReturnType<typeof deps.ensureActive> extends Promise<infer T> ? T : never,
    outboundText: string,
    payload: { content: string; images?: Array<{ data: string; mimeType: string }> },
    behavior: ReturnType<typeof toStreamingBehavior>,
    messageId: string | undefined,
  ): Promise<
    | { cancelledWindow: true; deferred?: false; threw?: undefined; disposition?: undefined }
    | { cancelledWindow?: false; deferred: true; threw?: undefined; disposition?: undefined }
    | { cancelledWindow?: false; deferred?: false; threw: unknown; disposition?: undefined }
    | { cancelledWindow?: false; deferred?: false; threw?: undefined; disposition: InputDisposition | undefined }
  > {
    try {
      const res = (await client.prompt(outboundText, payload.images, behavior)) as { disposition?: InputDisposition } | undefined
      if (!isLiveDeliveryEntry(sessionId, messageId)) return { cancelledWindow: true }
      return { disposition: res?.disposition }
    } catch (e) {
      settleDispatching(sessionId, 'reject-other')
      if (!isLiveDeliveryEntry(sessionId, messageId)) return { cancelledWindow: true }
      if (messageId !== undefined && classifyBusyRejection(e) === 'compacting') {
        warn('prompt rejected (compaction in progress) — retained pending, resend same id at compaction_end edge, sid=', sessionId, 'id=', messageId)
        // 未交 pi（deferred）: attempted 保持 false（拒绝不算已交）
        return { deferred: true }
      }
      if (messageId !== undefined) {
        const lastError = errorMessageOf(e)
        markOutboxFailed(sessionId, messageId, lastError)
        warn('delivery failed (retained pending, retry same id), sid=', sessionId, 'id=', messageId, lastError)
      }
      return { threw: e }
    }
  }

  async function sendCustomOutbound(
    sessionId: string,
    state: RegistryRuntimeState,
    msg: DeliveryMessage,
    payload: CustomPayload,
    intent: DeliveryIntent,
  ): Promise<{ accepted: true } | { accepted: false; deferred: 'compaction-wait' }> {
    const detailsId = customDeliveryIdOf(payload.details)
    if (detailsId === undefined) {
      throw new Error('[session-delivery] custom payload missing details.deliveryId (fail-closed)')
    }
    const behavior = toStreamingBehavior(intent)
    userStoppedGate.consumeForExplicitDelivery(sessionId)
    // Host Bridge 直发（C1 命令式控制）：通道 READY → session.inject_custom_message 反向
    // 方法（pi 侧 handler 直调 pi.sendMessage 落 custom_message）；未 READY（{ok:false}）→
    // 旧内部命令链（仅未发帧前）；已发帧后失败 throw = 明确失败，不回退重发（禁止双发）。
    // MF-11 副作用对齐旧链：ensureActive（拉起冷会话）+ watchClient（断连收尸跟踪）+
    // markDispatchingIfIdle（dispatching occupancy）+ compaction busy 延期分类——READY
    // 前后行为一致（不因切流微变）。
    if (deps.callPiBridge !== undefined) {
      const client = await deps.ensureActive(sessionId)
      watchClient(sessionId, state, client)
      markDispatchingIfIdle(sessionId)
      try {
        const bridged = await deps.callPiBridge(sessionId, 'session.inject_custom_message', {
          content: payload.content,
          details: payload.details,
          deliverAs: behavior === 'followUp' ? 'followUp' : 'steer',
        })
        if (bridged.ok) {
          anchorDispatchAccepted(sessionId, msg)
          markSessionActive(sessionId)
          notifySummaryUpsertSafe(sessionId)
          return { accepted: true }
        }
      } catch (e) {
        settleDispatching(sessionId, 'reject-other')
        // compaction busy 分类对齐旧链：延期而非报错（queued 留守，compaction_end 边沿重投）
        if (classifyBusyRejection(e) === 'compacting') {
          warn('custom send rejected via bridge (compaction in progress) — retained queued, retry at compaction_end edge, sid=', sessionId)
          return { accepted: false, deferred: 'compaction-wait' }
        }
        throw e
      }
    }
    const client = await deps.ensureActive(sessionId)
    watchClient(sessionId, state, client)
    if (typeof client.sendCustomMessage !== 'function') {
      throw new Error('[session-delivery] pi client has no sendCustomMessage bridge — refusing text fallback (fail-closed)')
    }
    markDispatchingIfIdle(sessionId)
    try {
      await client.sendCustomMessage({
        content: payload.content,
        details: payload.details,
        deliverAs: behavior === 'followUp' ? 'followUp' : 'steer',
      })
    } catch (e) {
      settleDispatching(sessionId, 'reject-other')
      if (classifyBusyRejection(e) === 'compacting') {
        warn('custom send rejected (compaction in progress) — retained queued, retry at compaction_end edge, sid=', sessionId)
        return { accepted: false, deferred: 'compaction-wait' }
      }
      throw e
    }
    anchorDispatchAccepted(sessionId, msg)
    markSessionActive(sessionId)
    notifySummaryUpsertSafe(sessionId)
    return { accepted: true }
  }

  /** 追踪单次 port.send 出站链（收敛副本永 fulfill，原 Promise 仍由内核消费受理/失败）。 */
  function trackInflightSend(state: RegistryRuntimeState, promise: Promise<unknown>): void {
    const settled = promise.then(() => undefined, () => undefined)
    state.pendingSends.add(settled)
    void settled.then(() => {
      state.pendingSends.delete(settled)
    })
  }

  /** 排空本 session 在途出站链：每轮等当前快照，再复查（受理回执 pump 出的后续出站也在内）。 */
  async function awaitInflightSends(state: RegistryRuntimeState): Promise<void> {
    while (state.pendingSends.size > 0) {
      await Promise.allSettled([...state.pendingSends])
    }
  }

  /** port.send 实现体（独立函数：flush 追踪它返回的 Promise，async 语义与原内联箭头一致）。 */
  async function sendFromPort(
    sessionId: string,
    state: RegistryRuntimeState,
    handleRef: { handle?: DeliveryHandleV2 },
    msg: DeliveryMessage,
    intent: DeliveryIntent,
  ): Promise<{ accepted: true } | { accepted: false; deferred: 'compaction-wait' } | { accepted: false; reason: string }> {
    const handle = handleRef.handle
    if (!handle) return { accepted: false, reason: 'runtime not ready' }
    if (msg.payload.kind === 'custom') {
      return await sendCustomOutbound(sessionId, state, msg, msg.payload, intent)
    }
    if (msg.payload.kind !== 'text') {
      throw new Error('[session-delivery] unsupported payload kind (expected text or custom)')
    }
    return await sendTextOutbound(sessionId, state, msg, msg.payload, intent)
  }

  /**
   * outbox flush：把 pending 投给内核（同步段不落 await——submit 等同步调用方的既有时序不变），
   * 返回「本次 flush 链落定」的 Promise（在途出站链 + deferred 启动校验重查链）；永不 reject。
   *
   * resendIds：调用方已确认不在 pi 队列的 attempted 记录（clear_queue 收回重投路径）——
   * deferredVerify 跳过门的唯一例外（attempted 单调保持 true 后，不能再靠 attempted=false
   * 让重投穿过启动校验跳过门）。
   */
  function flushOutboxOf(sessionId: string, resendIds?: ReadonlySet<string>): Promise<void> {
    const rt = runtimes.get(sessionId)
    if (!rt || rt.disposed || rt.revoking) return Promise.resolve()
    if (deps.isSessionArchived?.(sessionId) === true) {
      warn('flush skipped: session archived — records retained pending, sid=', sessionId)
      return Promise.resolve()
    }
    const state = deps.outboxStore.load(sessionId)
    const lane = laneOf(viewOf(sessionId))
    for (const record of sortPending(state)) {
      if (rt.disposed || rt.revoking) return Promise.resolve()
      if (rt.deferredVerify && record.attempted === true && resendIds?.has(record.messageId) !== true) continue
      if (rt.handle.entriesFull().active.some((e) => e.id === record.messageId)) continue
      const { message, opts } = buildOutboxSend(record)
      rt.handle.send(message, { ...opts, lane })
    }
    let verifyChain: Promise<void> | undefined
    if (rt.deferredVerify) {
      verifyChain = verifyOutboxOnStartupOf(sessionId).catch((e: unknown) =>
        warn('flush: startup verify re-check failed, sid=', sessionId, e),
      )
    }
    rt.handle.flush()
    return drainFlushChain(rt, verifyChain)
  }

  async function drainFlushChain(rt: SessionRuntime, verifyChain: Promise<void> | undefined): Promise<void> {
    await awaitInflightSends(rt)
    if (verifyChain !== undefined) {
      await verifyChain
      await awaitInflightSends(rt)
    }
  }

  // ── 运行时装配 ──────────────────────────────────────────────────────────

  function buildPort(
    sessionId: string,
    state: RegistryRuntimeState,
    handleRef: { handle?: DeliveryHandleV2 },
  ): Parameters<typeof createDelivery>[0] {
    return {
      supportedPayloads: ['text', 'custom'],
      isIdle: () => {
        const s = viewOf(sessionId)
        const occ = s?.occupancy
        return !!s && !isGeneratingTurn(occ?.turn) && occ?.compacting !== true && occ?.bash !== true
      },
      subscribeSettled: (cb) =>
        deps.subscribeAgentSettled((sid) => {
          if (sid === sessionId) cb()
        }),
      send: (msg, intent) => {
        const promise = sendFromPort(sessionId, state, handleRef, msg, intent)
        trackInflightSend(state, promise)
        return promise
      },
    }
  }

  function ensureSettledSub(sessionId: string, state: RegistryRuntimeState): void {
    if (state.unsubSettled || state.disposed) return
    state.unsubSettled = deps.subscribeAgentSettled((sid) => {
      if (sid !== sessionId) return
      if (state.deferredVerify) void verifyOutboxOnStartupOf(sessionId)
    })
  }

  function buildRuntime(sessionId: string): SessionRuntime {
    const state: RegistryRuntimeState = {
      sessionId,
      revoking: false,
      deferredVerify: false,
      verifying: false,
      disposed: false,
      pendingSends: new Set(),
    }
    const handleRef: { handle?: DeliveryHandleV2 } = {}
    const handle = createDelivery(buildPort(sessionId, state, handleRef), {
      intent: 'interrupt-at-turn-boundary',
      onSettled: (msg, outcome) => {
        deps.onSettledMessage?.(sessionId, msg, outcome)
        if (outcome === 'rejected') {
          warn('kernel delivery rejected (first-failure stop, retained pending), sid=', sessionId, failureLogPreview(msg))
          // checked 路径投递失败桥（artifact 评论域回执）：评论投递的 deliveryId 只在
          // custom payload details 上，text 回查不可达——本分支是消息域失败语义
          //（first-failure stop + retained pending）下唯一的失败通知点，checked 桥在此
          // 与 text 路径（onSettledMessage rejected）同点通知；重试 delivered 时评论域
          // 经 onDeliveryReceipt 回执状态机收敛。
          if (msg.payload.kind === 'custom') {
            const deliveryId = customDeliveryIdOf(msg.payload.details)
            if (deliveryId !== undefined) deps.onDeliveryRejected?.(sessionId, deliveryId, 'delivery rejected (first failure, may retry)')
          }
        }
      },
    })
    handleRef.handle = handle
    const rt: SessionRuntime = Object.assign(state, { handle })
    ensureSettledSub(sessionId, state)
    return rt
  }

  function ensureRuntime(sessionId: string): SessionRuntime {
    const existing = runtimes.get(sessionId)
    if (existing) return existing
    const rt = buildRuntime(sessionId)
    runtimes.set(sessionId, rt)
    notifyRuntimeCreated(sessionId)
    return rt
  }

  function notifyRuntimeCreated(sessionId: string): void {
    for (const cb of runtimeCreatedListeners) {
      try {
        cb(sessionId)
      } catch (e) {
        warn('onRuntimeCreated listener failed', sessionId, e)
      }
    }
  }

  async function verifyOutboxOnStartupOf(sessionId: string): Promise<void> {
    const rt = ensureRuntime(sessionId)
    if (rt.disposed || rt.verifying) return
    rt.verifying = true
    try {
      const view = viewOf(sessionId)
      if (isGeneratingTurn(view?.occupancy?.turn) || view?.occupancy?.compacting === true) {
        rt.deferredVerify = true
        warn('startup verify deferred: pi busy — re-check at next agent_settled edge, sid=', sessionId)
        return
      }
      if (rt.client === undefined) {
        try {
          watchClient(sessionId, rt, await deps.ensureActive(sessionId))
        } catch (e) {
          rt.deferredVerify = true
          warn('startup verify deferred: pi unavailable — re-check at next edge, sid=', sessionId, e)
          return
        }
      }
      const probe = await createOutboxPresenceProbe({ readActivePiEntries: readActivePiEntriesOf(rt) })
      if (rt.disposed) return
      const prev = deps.outboxStore.load(sessionId)
      const plan = takeStartupPlan(prev, probe)
      if (plan.verified.length > 0 || plan.resend.length > 0) {
        deps.outboxStore.save(sessionId, plan.nextState)
      }
      rt.deferredVerify = plan.deferred.length > 0
      await flushOutboxOf(sessionId)
      if (plan.deferred.length > 0) {
        warn('startup verify: verdict deferred — re-check at next agent_settled edge, sid=', sessionId, plan.deferred)
      }
    } finally {
      rt.verifying = false
    }
  }

  /**
   * clear_queue 全收后重投非目标文本（cancel 已收回 pi 整个队列）：
   * - 命中 outbox 待送达记录（按末标记归身份）→ 删内核旧条目 + 清 lastError 但
   *   **attempted 保持原值**（resendFacts：单调不回退——消息曾交过 pi，重投不改变该事实），
   *   由 flushOutbox 同 id 重投（保留 images/intent，走同一出站装配）且以 resendIds
   *   穿过 deferredVerify 跳过门（已确认不在 pi 队列，重投不重复）；
   * - 非 outbox 归属文本（扩展直注等）→ 按原队列行为原样回注，不丢弃。
   */
  async function reinjectClearedTexts(
    sessionId: string,
    rt: SessionRuntime,
    cleared: { steering: string[]; followUp: string[] },
    excludeIds: ReadonlySet<string>,
  ): Promise<void> {
    const queues: Array<{ texts: readonly string[]; behavior: 'steer' | 'followUp' }> = [
      { texts: cleared.steering, behavior: 'steer' },
      { texts: cleared.followUp, behavior: 'followUp' },
    ]
    let requeued = false
    const requeuedIds = new Set<string>()
    for (const { texts, behavior } of queues) {
      for (const text of texts) {
        if (typeof text !== 'string' || text === '') continue
        const markerId = extractLastMessageId(text)
        if (markerId !== null && excludeIds.has(markerId)) continue
        if (markerId !== null && isMessageId(markerId)) {
          const state = deps.outboxStore.load(sessionId)
          const record = state.pending.find((m) => m.messageId === markerId)
          if (record !== undefined) {
            // resend 转移：attempted 不回退（单调）；clear lastError（重投受理前不显示旧失败）
            const facts = resendFacts(retryAcceptedFacts(factsFromOutboxMessage(record)))
            const next: OutboxMessage = { ...record, attempted: facts.attempted }
            delete next.lastError
            applyOutbox(sessionId, state, upsertPending(state, next))
            try {
              rt.handle.cancel(markerId)
            } catch (e) {
              warn('cancel: requeue kernel entry reclaim failed, sid=', sessionId, markerId, e)
            }
            requeued = true
            requeuedIds.add(markerId)
            continue
          }
        }
        try {
          await rt.client?.prompt(text, undefined, behavior)
        } catch (e) {
          warn('cancel: reinject of cleared non-outbox text failed, sid=', sessionId, e)
        }
      }
    }
    if (requeued) void flushOutboxOf(sessionId, requeuedIds)
    rt.handle.flush()
  }

  /** 内核条目回收（取消/撤回共用）：失败仅 warn（in-memory 投影保留，不阻断终态装配）。 */
  function reclaimKernelEntry(sessionId: string, rt: SessionRuntime, id: string): void {
    try {
      rt.handle.cancel(id)
    } catch (e) {
      warn('cancel: kernel entry reclaim failed (kept in-memory projection), sid=', sessionId, id, e)
    }
  }

  async function cancelEntryOf(sessionId: string, clientUuid: string): Promise<DeliveryCancelOutcome> {
    const rt = runtimes.get(sessionId)
    if (!rt) return { cancelled: false, reason: 'session delivery unknown' }
    if (viewOf(sessionId) === undefined) return { cancelled: false, reason: 'session not found' }
    const id = bareMarkerId(clientUuid)
    const state = deps.outboxStore.load(sessionId)
    const record = state.pending.find((m) => m.messageId === id)
    if (record === undefined) return { cancelled: false, reason: 'not found' }
    // 未入队（从未交 pi / 明确失败 / 已收回但尚未重新交通道）：本地直删，不碰 pi 队列
    //（clear_queue 会连带清掉别的消息）
    const liveEntry = rt.handle.entriesFull().active.find((e) => e.id === id)
    if (isLocallyRecallable(record, liveEntry)) {
      applyOutbox(sessionId, state, removePending(state, id))
      reclaimKernelEntry(sessionId, rt, id)
      return recalledOutcomeOf(record)
    }
    // 已交 pi：先按 pi 队列快照（queue_update）判目标是否在队；不在队则不清队列，
    // 快照缺席时回落 clear_queue 全收 → 按末标记分拣；未命中 = 不可撤，内核条目与 outbox 均不动
    const primitive = queuePrimitive(rt.client)
    const notRecalled = (): DeliveryCancelOutcome => ({
      cancelled: false,
      reason: 'handed to pi and not recalled — revoke via delivered-layer tree rewind (session.revokeMessage)',
    })
    if (!primitive) return notRecalled()
    if (isSnapshotMissingTarget(rt.queueTexts, id)) return notRecalled()
    let cleared: { steering: string[]; followUp: string[] }
    try {
      cleared = await primitive.clearQueue()
    } catch (e) {
      warn('cancel: clear_queue failed, sid=', sessionId, e)
      return notRecalled()
    }
    const recalled = clearedTextsRecallTarget(cleared, id)
    if (recalled) {
      // await 后 fresh load（见 applyOutbox 约定）：clearQueue 在途期间可能并发 submit / 送达确认
      const fresh = deps.outboxStore.load(sessionId)
      applyOutbox(sessionId, fresh, removePending(fresh, id))
      reclaimKernelEntry(sessionId, rt, id)
    }
    // 其余被全收的文本必须重投（否则滞留丢失）；目标命中时排除目标自身
    await reinjectClearedTexts(sessionId, rt, cleared, new Set(recalled ? [id] : []))
    return recalled ? recalledOutcomeOf(record) : notRecalled()
  }

  function editEntryOf(sessionId: string, clientUuid: string, input: DeliveryEditInput): DeliveryEditOutcome {
    const rt = runtimes.get(sessionId)
    if (!rt) return { edited: false, reason: 'not-found' }
    if (viewOf(sessionId) === undefined) return { edited: false, reason: 'not-found' }
    const id = bareMarkerId(clientUuid)
    const state = deps.outboxStore.load(sessionId)
    const record = state.pending.find((m) => m.messageId === id)
    if (record === undefined) return { edited: false, reason: 'not-found' }
    const live = rt.handle.entriesFull().active.find((e) => e.id === id)
    if (live !== undefined && live.attempted === true) return { edited: false, reason: 'busy' }
    const images = imagesOfRecord(record)
    if (live !== undefined && !rt.handle.edit(id, {
      kind: 'text',
      content: input.content,
      ...(images.length > 0 ? { images } : {}),
    })) {
      return { edited: false, reason: 'busy' }
    }
    const next: OutboxMessage = { ...record, content: input.content }
    // retryAccepted：清 lastError，attempted 不动（编辑后重新投递不清 attempted 事实）
    const facts = retryAcceptedFacts(factsFromOutboxMessage(record))
    next.attempted = facts.attempted
    delete next.lastError
    if (input.segments !== undefined) next.segments = input.segments
    applyOutbox(sessionId, state, upsertPending(state, next))
    // segments 变更同步刷新 sidecar（与 attachSegments 同款 fire-and-forget，写失败 warn 不阻断 edit）；
    // 空数组同 attachSegments 早退语义（不写 sidecar）
    if (input.segments !== undefined && input.segments.length > 0) {
      void attachSegmentsSidecar(sessionId, id, input.segments).catch((e: unknown) =>
        warn('edit: segments sidecar write failed (non-blocking), sid=', sessionId, 'id=', id, e),
      )
    }
    rt.handle.flush()
    return { edited: true }
  }

  async function readTranscriptEntries(sessionId: string, rt: SessionRuntime): Promise<unknown[] | null> {
    const client = rt.client
    if (!client) return null
    try {
      const msg = (await client.getEntries()) as { data?: { entries?: unknown } }
      const entries = msg.data?.entries
      return Array.isArray(entries) ? entries : null
    } catch (e) {
      warn('transcript entries read failed (locate), sid=', sessionId, e)
      return null
    }
  }

  function locateEntryByEntryId(entries: readonly unknown[], entryId: string): DeliveryLocateOutcome | undefined {
    for (const entry of entries) {
      const e = entry as { id?: unknown; type?: unknown; message?: { role?: unknown; content?: unknown } }
      if (typeof e?.id !== 'string' || e.id === '' || e.id !== entryId) continue
      if (e.type !== 'message' || typeof e.message !== 'object' || e.message === null) {
        return { layer: 'landed', entryId: e.id, content: '' }
      }
      return {
        layer: 'landed',
        entryId: e.id,
        content: piContentText(e.message.content),
        ...(typeof e.message.role === 'string' ? { role: e.message.role } : {}),
      }
    }
    return undefined
  }

  function locateDeliveryIdInTranscript(entries: readonly unknown[], deliveryId: string): DeliveryLocateOutcome | undefined {
    for (const entry of entries) {
      const e = entry as {
        id?: unknown
        type?: unknown
        customType?: unknown
        details?: unknown
        content?: unknown
        message?: { role?: unknown; content?: unknown }
      }
      if (typeof e?.id !== 'string' || e.id === '') continue
      if (e.type === 'custom_message') {
        if (e.customType === SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE && customDeliveryIdOf(e.details) === bareMarkerId(deliveryId)) {
          return { layer: 'landed', entryId: e.id, content: typeof e.content === 'string' ? e.content : '' }
        }
        continue
      }
      if (e.type === 'message' && e.message?.role === 'user') {
        const text = piContentText(e.message.content)
        if (text !== '' && extractLastMessageId(text) === bareMarkerId(deliveryId)) {
          return { layer: 'landed', entryId: e.id, content: text, role: 'user' }
        }
      }
    }
    return undefined
  }

  async function locateEntryOf(sessionId: string, key: DeliveryLocateKey): Promise<DeliveryLocateOutcome | null> {
    const rt = runtimes.get(sessionId)
    if (!rt) return null
    const entries = await readTranscriptEntries(sessionId, rt)
    if (entries === null) throw new DeliveryTranscriptReadError(sessionId, 'get_entries unavailable')
    if (key.entryId !== undefined) {
      const byEntry = locateEntryByEntryId(entries, key.entryId)
      if (byEntry !== undefined) return byEntry
    }
    if (key.deliveryId !== undefined) {
      const id = bareMarkerId(key.deliveryId)
      const landed = locateDeliveryIdInTranscript(entries, id)
      if (landed !== undefined) return landed
      const state = deps.outboxStore.load(sessionId)
      const record = state.pending.find((m) => m.messageId === id)
      if (record !== undefined) return { layer: 'pending', deliveryId: record.messageId, content: record.content }
    }
    if (key.content !== undefined && key.content !== '') {
      const state = deps.outboxStore.load(sessionId)
      const hits = state.pending.filter((m) => m.content.includes(key.content as string))
      if (hits.length > 1) throw new DeliveryLocateAmbiguousError(sessionId, hits.map((m) => m.messageId))
      if (hits.length === 1) return { layer: 'pending', deliveryId: hits[0]!.messageId, content: hits[0]!.content }
    }
    return null
  }

  function hasInFlightExecution(sessionId: string): boolean {
    return isGeneratingTurn(viewOf(sessionId)?.occupancy?.turn)
  }

  function waitForSettleEdge(sessionId: string): { promise: Promise<void>; cancel: () => void } {
    let unsub: (() => void) | undefined
    let done = false
    let resolveOnce: () => void = () => {}
    const finish = (): void => {
      if (done) return
      done = true
      unsub?.()
      closeDisconnectHandlers.delete(onDisconnect)
      resolveOnce()
    }
    const promise = new Promise<void>((resolve) => {
      resolveOnce = resolve
      unsub = deps.subscribeAgentSettled((sid) => {
        if (sid === sessionId) finish()
      })
    })
    const onDisconnect = (sid: string): void => {
      if (sid === sessionId) finish()
    }
    closeDisconnectHandlers.add(onDisconnect)
    return {
      promise,
      cancel: () => {
        done = true
        unsub?.()
        closeDisconnectHandlers.delete(onDisconnect)
      },
    }
  }

  function countUnsettledOf(sessionId: string): number | undefined {
    const state = deps.outboxStore.load(sessionId)
    const kernelActive = runtimes.get(sessionId)?.handle.entriesFull().active ?? []
    const kernelIds = new Set<string>(kernelActive.map((e) => e.id))
    let unsettled = state.pending.filter((m) => !kernelIds.has(m.messageId)).length + kernelActive.length
    const store = deps.createDeliveryStore?.(sessionId)
    if (!store) return unsettled
    try {
      const all = store.loadAll()
      unsettled += countUnsettledRecords(all, store.loadTerminalIds())
      return unsettled
    } catch (e) {
      warn('countUnsettled: delivery records read failed, sid=', sessionId, e)
      return undefined
    }
  }

  async function closeTargetOf(
    sessionId: string,
    opts?: { force?: boolean },
  ): Promise<CloseTargetResult> {
    const force = opts?.force === true
    const inFlight = hasInFlightExecution(sessionId)
    if (inFlight && !force) {
      return { closed: false, running: true, hint: CLOSE_BUSY_HINT }
    }
    if (inFlight) {
      const edge = waitForSettleEdge(sessionId)
      try {
        const client = await deps.ensureActive(sessionId)
        await client.abort()
        await edge.promise
      } catch (e) {
        edge.cancel()
        warn('closeTarget: abort in-flight execution failed; archiving on current facts, sid=', sessionId, e)
      }
    }
    if (deps.archiveTarget) {
      await deps.archiveTarget(sessionId)
    }
    const pending = countUnsettledOf(sessionId)
    return pending === undefined ? { closed: true } : { closed: true, pending }
  }

  /**
   * 队列区帧派生视图（outbox pending 全量 ∪ 内核 active 去重 + delivered 窗口）：
   * flushOutbox 在 deferredVerify 窗会跳过 attempted 记录（不发内核），只取内核 projection()
   * 会把这类已受理消息漏出队列区。内核 active 条目原样保留（字段即内核真值），
   * outbox-only 记录按提交序补在 pending 尾部（attempted/lastError 取 outbox 记录）。
   */
  function mergedProjectionOf(sessionId: string): DeliveryEntriesProjection | undefined {
    const rt = runtimes.get(sessionId)
    if (!rt) return undefined
    const base = rt.handle.projection()
    const outbox = deps.outboxStore.load(sessionId)
    const seenIds = new Set<string>(base.entries.map((e) => e.id))
    const pendingEntries: DeliveryEntry[] = base.entries.filter((e) => e.state === 'pending')
    const lane = laneOf(viewOf(sessionId))
    for (const record of sortPending(outbox)) {
      if (seenIds.has(record.messageId)) continue
      const images = imagesOfRecord(record)
      // outbox-only 条目的 attempted/lastError 取同一 facts 适配器（与 wire 派生同源）
      const facts = factsFromOutboxMessage(record)
      pendingEntries.push({
        id: record.messageId,
        state: 'pending',
        lane,
        intent: deliveryIntentOf(record.intent),
        payload: { kind: 'text', content: record.content, ...(images.length > 0 ? { images } : {}) },
        createdAt: record.createdAt,
        updatedAt: record.createdAt,
        attempted: facts.attempted,
        ...(facts.lastError !== undefined ? { lastError: facts.lastError } : {}),
      })
    }
    const delivered = base.entries.filter((e) => e.state === 'delivered')
    return { entries: [...pendingEntries, ...delivered] }
  }

  const registry: SessionDeliveryRegistry = {
    getOrCreateDelivery(sessionId) {
      return ensureRuntime(sessionId).handle
    },
    getDelivery(sessionId) {
      return runtimes.get(sessionId)?.handle
    },
    onRuntimeCreated(cb) {
      runtimeCreatedListeners.add(cb)
      return () => runtimeCreatedListeners.delete(cb)
    },
    attachSegments(sessionId, clientUuid, segments) {
      if (segments.length === 0) return
      if (viewOf(sessionId) === undefined) return
      const id = bareMarkerId(clientUuid)
      const state = deps.outboxStore.load(sessionId)
      const record = state.pending.find((m) => m.messageId === id)
      if (record === undefined) return
      applyOutbox(sessionId, state, upsertPending(state, { ...record, segments }))
      // segments.json sidecar 唯一写入口（重开/历史读链按 messageId 回填 badge）：fire-and-forget，
      // 写失败 warn 不阻断投递（badge 回填是增强面非投递正确性）
      void attachSegmentsSidecar(sessionId, record.messageId, segments).catch((e: unknown) =>
        warn('attachSegments: sidecar write failed (non-blocking), sid=', sessionId, 'id=', record.messageId, e),
      )
    },
    submit(sessionId, input) {
      if (deps.isSessionArchived?.(sessionId) === true) {
        throw new Error(`submit refused: session archived (sid=${sessionId})`)
      }
      if (viewOf(sessionId) === undefined) {
        throw new Error(`submit refused: session not registered (sid=${sessionId})`)
      }
      // 合法 clientUuid（editAndResend 等调用方签发）沿用为领域 id；否则 runtime 签发
      const messageId =
        input.clientUuid !== undefined && isDeliveryClientId(input.clientUuid)
          ? bareMarkerId(input.clientUuid)
          : randomUUID()
      const intent = input.intent ?? 'interrupt-at-turn-boundary'
      const record: OutboxMessage = {
        messageId,
        content: input.content,
        intent: toStreamingBehavior(intent),
        createdAt: Date.now(),
        attempted: false,
        ...(input.images !== undefined && input.images.length > 0 ? { images: input.images } : {}),
      }
      const prev = deps.outboxStore.load(sessionId)
      applyOutbox(sessionId, prev, upsertPending(prev, record))
      ensureRuntime(sessionId)
      void flushOutboxOf(sessionId)
      return { messageId, clientUuid: messageId, state: 'pending', lane: laneOf(viewOf(sessionId)) }
    },
    async cancel(sessionId, clientUuid) {
      return cancelEntryOf(sessionId, clientUuid)
    },
    peek(sessionId, clientUuid) {
      const id = bareMarkerId(clientUuid)
      const state = deps.outboxStore.load(sessionId)
      const record = state.pending.find((m) => m.messageId === id)
      if (record === undefined) return undefined
      return {
        found: true,
        content: record.content,
        ...(record.segments !== undefined && record.segments.length > 0 ? { segments: record.segments as Segment[] } : {}),
      }
    },
    async edit(sessionId, clientUuid, input) {
      return editEntryOf(sessionId, clientUuid, input)
    },
    drain(sessionId) {
      const rt = runtimes.get(sessionId)
      if (!rt) return []
      const state = deps.outboxStore.load(sessionId)
      const drafts = state.pending.map((m) => ({
        clientUuid: m.messageId,
        content: m.content,
        ...(m.segments !== undefined && m.segments.length > 0 ? { segments: m.segments as Segment[] } : {}),
      }))
      // outbox 先置空再撤内核条目（帧装配读 outbox：反序会让 onChange 帧仍带旧 pending）
      if (viewOf(sessionId) !== undefined) deps.outboxStore.save(sessionId, createEmptyOutboxState())
      for (const entry of [...rt.handle.entriesFull().active]) {
        try {
          rt.handle.cancel(entry.id)
        } catch (e) {
          if (!(e instanceof DeliveryReclaimError)) warn('drain: kernel cancel failed, sid=', sessionId, entry.id, e)
        }
      }
      const primitive = queuePrimitive(rt.client)
      if (primitive) {
        void primitive.clearQueue().catch((e: unknown) => warn('drain: clear_queue failed, sid=', sessionId, e))
      }
      return drafts
    },
    entries(sessionId) {
      return runtimes.get(sessionId)?.handle.entriesFull()
    },
    deliveryProjection(sessionId) {
      return mergedProjectionOf(sessionId)
    },
    piQueueDepth(sessionId) {
      const state = deps.outboxStore.load(sessionId)
      return state.pending.filter((m) => m.attempted).length
    },
    async sendDirect(sessionId, content, meta) {
      const rt = ensureRuntime(sessionId)
      const client = await deps.ensureActive(sessionId)
      watchClient(sessionId, rt, client)
      const injection = await injector.inject(client, content, deps.getSession(sessionId)?.cwd)
      // 显式投递放行（清 userStopped 标记）：与内核出站链 sendTextOutbound 同一前置语义——
      // 新投递开的 turn 的 agent_start 回流必须晚于清标记（清在 prompt RPC 发出之前），
      // 否则门禁会把本投递的回合误掐（restore-abort）。
      userStoppedGate.consumeForExplicitDelivery(sessionId)
      markDispatchingIfIdle(sessionId)
      try {
        try {
          await client.prompt(injection.text, undefined, undefined)
        } catch (e) {
          if (classifyBusyRejection(e) !== 'processing') throw e
          warn('direct prompt rejected (agent processing) — retrying once with streamingBehavior, sid=', sessionId)
          await client.prompt(injection.text, undefined, toStreamingBehavior('interrupt-at-turn-boundary'))
        }
      } catch (e) {
        settleDispatching(sessionId, 'reject-other')
        throw e
      }
      if (meta !== undefined) {
        anchorDispatchAccepted(sessionId, { payload: { kind: 'text', content }, meta })
      }
      publishSkillNotices(deps.getMessageBus(), sessionId, content, injection.notices, deps.getWatermark?.(sessionId))
      markSessionActive(sessionId)
      notifySummaryUpsertSafe(sessionId)
    },
    hasDeliveryActivity(sessionId) {
      const state = deps.outboxStore.load(sessionId)
      if (state.pending.length > 0) return true
      const rt = runtimes.get(sessionId)
      return rt !== undefined && rt.handle.depth() > 0
    },
    async reconcile(sessionId, _trigger) {
      void flushOutboxOf(sessionId)
      runtimes.get(sessionId)?.handle.flush()
    },
    flushOutbox(sessionId) {
      return flushOutboxOf(sessionId)
    },
    async verifyOutboxOnStartup(sessionId) {
      return verifyOutboxOnStartupOf(sessionId)
    },
    countUnsettled(sessionId) {
      return countUnsettledOf(sessionId)
    },
    closeTarget(sessionId, opts) {
      return closeTargetOf(sessionId, opts)
    },
    locateEntry(sessionId, key) {
      return locateEntryOf(sessionId, key)
    },
    async revokeQueued(sessionId, deliveryId) {
      const outcome = await cancelEntryOf(sessionId, deliveryId)
      if (outcome.cancelled) return { revoked: true, content: outcome.content }
      if (outcome.reason === 'busy') return { revoked: false, reason: 'busy' }
      return { revoked: false }
    },
    async editQueued(sessionId, deliveryId, content) {
      const outcome = editEntryOf(sessionId, deliveryId, { content })
      return outcome.edited ? { edited: true } : { edited: false, reason: outcome.reason }
    },
    onPiDisconnected(sessionId) {
      for (const handler of [...closeDisconnectHandlers]) handler(sessionId)
      const rt = runtimes.get(sessionId)
      if (!rt || rt.disposed) return
      for (const entry of rt.handle.entriesFull().active) {
        if (entry.attempted !== true) continue
        warn('pi disconnected: delivery result unknown — startup verify re-checks by messageId, sid=', sessionId, 'id=', entry.id)
        deps.getMessageBus()?.publish(sessionId, {
          type: 'message.error',
          payload: {
            sessionId,
            message: '投递结果未知（pi 连接已断开）——消息按身份登记，重连后自动核验补投，不会重复投递已送达的消息。',
          },
        })
      }
    },
    beginRevokeHold(sessionId) {
      const rt = ensureRuntime(sessionId)
      if (rt.revoking) return false
      rt.revoking = true
      return true
    },
    endRevokeHold(sessionId) {
      const rt = runtimes.get(sessionId)
      if (!rt) return
      rt.revoking = false
      void flushOutboxOf(sessionId)
    },
    notifyHoldRelease(sessionId) {
      void flushOutboxOf(sessionId)
      runtimes.get(sessionId)?.handle.flush()
    },
    dispose(sessionId) {
      const rt = runtimes.get(sessionId)
      if (!rt) return
      rt.disposed = true
      rt.unsubClient?.()
      rt.unsubSettled?.()
      rt.handle.dispose()
      runtimes.delete(sessionId)
    },
    disposeAll() {
      for (const sid of [...runtimes.keys()]) registry.dispose(sid)
    },
  }

  return registry
}
