/**
 * DesignCommentAdapter —— design 默认 CommentAdapter 实现。
 *
 * execute(command) 在自身事务内完成状态判定 + 副作用 + 持久化（单文件 store + 四态
 * workflow）。投递两阶段：deliver/resend 生成 deliveryId（= clientUuid）→ 调注入的
 * sendDelivery 发评论块 → 受理后追加 DeliveryRecord(accepted) + 切 activeDeliveryId。
 * 回执 delivered open→applying；rejected/cancelled 回 open 并清 active；同态幂等、
 * 冲突终态抛 delivery_conflict（由 CommentService 转回执错误）。
 */
import { randomUUID } from 'node:crypto'
import {
  commentError,
  pendingResponseOf,
  renderCommentDeliveryBlock,
  type ArtifactKey,
  type CommentAdapter,
  type CommentCommand,
  type CommentCommandResult,
  type CommentThread,
  type DeliveryReceipt,
  type ThreadView,
} from '@zhushanwen/extension-protocol'
import { designThreadMachine, type DesignThreadState } from './workflow'
import { transitionDeliveryRecord } from './delivery-record-machine'
import { CommentsStoreCorruptError, DesignCommentsStore, SessionDeletedError, type CommentsFs } from './store'
import { logger } from '../../../../infra/logger.js'

export type SendDeliveryResult =
  | { ok: true }
  | { ok: false; reason: string }

export type SendDelivery = (sessionId: string, content: string, deliveryId: string) => Promise<SendDeliveryResult>

export type DesignCommentAdapterOptions = {
  dataDir?: string
  fs?: CommentsFs
  sendDelivery?: SendDelivery
}

const RECOVER_INVALID_TRANSITION = '该线程当前状态不允许此动作：重新 comment.list 读取状态后按可用 actions 操作'
const RECOVER_OWNERSHIP = '评论线程不属于该产物 / 会话：核对 ArtifactKey 后重试'

export class DesignCommentAdapter implements CommentAdapter {
  readonly providerId = 'file' as const
  private readonly dataDir?: string
  private readonly fs?: CommentsFs
  private readonly stores = new Map<string, DesignCommentsStore>()
  private sendDelivery: SendDelivery
  private receiptSink: ((receipt: DeliveryReceipt) => Promise<unknown>) | undefined
  private markDispatchedSink:
    | ((sessionId: string, threadId: string, deliveryId: string) => Promise<unknown>)
    | undefined
  private revisionOf: (key: ArtifactKey) => Promise<string>
  private readonly turnEndedFlags = new Set<string>()
  private readonly knownSessions = new Set<string>()
  private readonly inFlightSends = new Set<string>()
  /** A5 会话内存副本（已应用恢复推导的派生视图）：写路径全在 per-session mutation 队列内
   *  （save 是唯一写点），memo 读省去每次 list/get 的同步 readFile+JSON.parse。会话真删除
   *  由 forgetSession 清（A13，组合根挂 session 销毁汇聚点）；外部改盘不在监控范围（非
   *  taiji 自有状态，重启/会话重建兜底）。 */
  private readonly loadedMemo = new Map<string, CommentThread[]>()

  constructor(opts: DesignCommentAdapterOptions = {}) {
    this.dataDir = opts.dataDir
    this.fs = opts.fs
    this.sendDelivery =
      opts.sendDelivery ??
      (async () => ({ ok: false, reason: 'delivery_dispatcher_not_configured' as string }))
    this.revisionOf = async () => ''
  }

  setRevisionResolver(fn: (key: ArtifactKey) => Promise<string>): void {
    this.revisionOf = fn
  }

  private storeFor(sessionId: string): DesignCommentsStore {
    this.knownSessions.add(sessionId)
    let s = this.stores.get(sessionId)
    if (s === undefined) {
      s = new DesignCommentsStore({ sessionId, dataDir: this.dataDir, fs: this.fs })
      this.stores.set(sessionId, s)
    }
    return s
  }

  setSendDelivery(send: SendDelivery): void {
    this.sendDelivery = send
  }

  /** 投递失败（下游拒收）回执的入队出口（runtime 组合根接 CommentService.onDeliveryReceipt）。 */
  setReceiptSink(sink: (receipt: DeliveryReceipt) => Promise<unknown>): void {
    this.receiptSink = sink
  }

  /** dispatched 标记回写的入队出口（runtime 组合根接 CommentService.markDispatched——存储写同序）。 */
  setMarkDispatchedSink(sink: (sessionId: string, threadId: string, deliveryId: string) => Promise<unknown>): void {
    this.markDispatchedSink = sink
  }

  /**
   * 崩溃恢复推导（纯内存视图变换）：accepted 记录若不属于本进程在途发送（进程重启后），
   * 无回执来源 → 归 rejected 并释放 activeDeliveryId（事实驱动：不猜已送达，允许用户重
   * 发）；本进程在途发送不受影响。只作用于内存副本，不落盘——这里写盘会绕过 per-session
   * mutation 队列（存储写同序不变量，list() 触发的恢复重写曾与在途 execute 产生丢
   * dispatched 标记的竞态）；恢复推导幂等，持久化由下一次入队 mutation 的 load→改→save
   * 自然顺带完成。
   */
  private deriveInMemory(threads: CommentThread[]): CommentThread[] {
    const stale = (d: { deliveryId: string; status: string; dispatched?: boolean }): boolean =>
      d.status === 'accepted' && d.dispatched !== true && !this.inFlightSends.has(d.deliveryId)
    return threads.map((t) => {
      if (!t.deliveries.some(stale)) return t
      const deliveries = t.deliveries.map((d) =>
        stale(d) ? transitionDeliveryRecord(d, { type: 'load_unconfirmed' }) : d,
      )
      const activeUnconfirmed =
        t.activeDeliveryId !== null && !this.inFlightSends.has(t.activeDeliveryId)
      return {
        ...t,
        deliveries,
        activeDeliveryId: activeUnconfirmed ? null : t.activeDeliveryId,
        state: activeUnconfirmed && t.state === 'applying' ? 'open' : t.state,
      }
    })
  }

  /** A5：memo 命中零磁盘 IO；未命中读盘一次并做恢复推导后入 memo。返回浅拷贝——调用方
   *  （execute 等）直接 push/按位替换元素数组，浅拷贝隔离使 save 失败时 memo 不被半途污染
   *  （元素本体全仓按不可变替换约定，从不就地改）。 */
  private load(sessionId: string): CommentThread[] {
    const cached = this.loadedMemo.get(sessionId)
    if (cached !== undefined) return cached.slice()
    const derived = this.deriveInMemory(this.storeFor(sessionId).load())
    this.loadedMemo.set(sessionId, derived)
    return derived.slice()
  }

  private save(sessionId: string, threads: CommentThread[]): void {
    this.storeFor(sessionId).save(threads)
    // A5 写穿：memo = 本次落盘内容本身（不再二次 deriveInMemory——保存的线程本就来自已应用
    // 推导的 load，且 startDelivery 的 save 先于 inFlightSends.add 执行，save 点二次推导会把
    // 刚受理的在途投递误判 stale；推导只属 load 首读。）
    this.loadedMemo.set(sessionId, threads)
  }

  /** 会话回收（A13：session 真删除挂点调，组合根接线）：memo / store 实例 / knownSessions /
   *  turnEndedFlags（限本会话线程）全部清，knownSessions 跨会话归属遍历与「删后同 id 重建」
   *  语义保持（重建 = storeFor 重新建 store，首次 load 重新读盘推导）。 */
  forgetSession(sessionId: string): void {
    const memo = this.loadedMemo.get(sessionId)
    if (memo !== undefined) {
      for (const t of memo) this.turnEndedFlags.delete(t.threadId)
    }
    this.loadedMemo.delete(sessionId)
    this.stores.delete(sessionId)
    this.knownSessions.delete(sessionId)
  }

  private corruptResult(sessionId: string): CommentCommandResult {
    return { error: commentError('comments_store_corrupt', `评论存储损坏：修复或删除 ${this.storeFor(sessionId).path()} 后重试`) }
  }

  async list(sessionId: string, key?: ArtifactKey): Promise<CommentThread[]> {
    const threads = this.load(sessionId)
    if (key === undefined) return threads
    return threads.filter(
      (t) => t.providerId === key.providerId && t.artifactId === key.artifactId && t.sessionId === key.sessionId,
    )
  }

  async get(sessionId: string, threadId: string): Promise<CommentThread | null> {
    return this.load(sessionId).find((t) => t.threadId === threadId) ?? null
  }

  view(thread: CommentThread): ThreadView {
    const state = thread.state
    const pendingResponse = pendingResponseOf(thread)
    const latest = thread.deliveries[thread.deliveries.length - 1]
    const active = thread.activeDeliveryId
      ? thread.deliveries.find((d) => d.deliveryId === thread.activeDeliveryId) ?? null
      : null
    // 稳定键（非显示文案）：面板经 i18n 词表渲染（panel.artifact.badge.<key>），en-US 可用
    let badgeKey = 'pending_send'
    if (state === 'resolved') badgeKey = 'resolved'
    else if (state === 'needs_review') badgeKey = 'needs_review'
    // 受理后未回执 = 投递中（即使线程已在 applying 的 resend 新周期，徽标指向新投递）；
    // delivered 回执后 active.status=delivered 才落回 applying 的「待响应」。
    else if (active?.status === 'accepted') badgeKey = 'delivering'
    else if (state === 'applying') badgeKey = 'awaiting_response'
    else if (latest !== undefined && (latest.status === 'rejected' || latest.status === 'cancelled')) {
      badgeKey = latest.status === 'rejected' ? 'delivery_rejected' : 'delivery_cancelled'
    }
    const actions: Array<{ id: string }> =
      state === 'applying'
        ? [{ id: 'resend' }, { id: 'resolve' }]
        : state === 'needs_review'
          ? [{ id: 'accept' }, { id: 'resolve' }, { id: 'reopen' }]
          : state === 'resolved'
            ? [{ id: 'reopen' }]
            : [{ id: 'resolve' }]
    const reason = latest?.reason
    return {
      badgeKey,
      pendingResponse,
      turnEndedAfterDelivery: pendingResponse && this.turnEndedFlags.has(thread.threadId),
      actions,
      ...(reason !== undefined ? { deliveryReason: reason } : {}),
    }
  }

  private transition(thread: CommentThread, event: 'delivered' | 'respond_adopted' | 'respond_rejected' | 'accept' | 'resolve' | 'reopen'): CommentThread {
    const from = thread.state as DesignThreadState
    const res = designThreadMachine.transition(from, event)
    if (res.state === null) return thread
    return { ...thread, state: res.state }
  }

  private canTransition(thread: CommentThread, event: Parameters<DesignCommentAdapter['transition']>[1]): boolean {
    try {
      designThreadMachine.transition(thread.state as DesignThreadState, event)
      return true
    } catch {
      return false
    }
  }

  private ownCheck(thread: CommentThread, key: ArtifactKey): CommentCommandResult | null {
    if (thread.sessionId !== key.sessionId || thread.providerId !== key.providerId || thread.artifactId !== key.artifactId) {
      return { error: commentError('ownership_mismatch', RECOVER_OWNERSHIP) }
    }
    return null
  }

  /**
   * 投递受理：单活跃投递（active 投递仍为 accepted → 任何入口 deliver/resend 一律
   * deliver_in_progress 拒绝）；受理即落 accepted 记录 + activeDeliveryId，下游发送异步
   * （挂起不占死 per-session 队列），发送失败经回执入口转 rejected。
   */
  private startDelivery(
    thread: CommentThread,
    threads: CommentThread[],
    idx: number,
    scopeSessionId: string,
  ): CommentCommandResult {
    const active = thread.activeDeliveryId !== null
      ? thread.deliveries.find((d) => d.deliveryId === thread.activeDeliveryId)
      : undefined
    if (active?.status === 'accepted') {
      return { error: commentError('deliver_in_progress', '该线程已有进行中的投递：等待回执送达，或待回执后 resend') }
    }
    const deliveryId = `u-${randomUUID()}`
    const block = renderCommentDeliveryBlock([thread], {
      sessionId: thread.sessionId,
      providerId: thread.providerId,
      artifactId: thread.artifactId,
    }, [deliveryId])
    const record = { deliveryId, status: 'accepted' as const, at: Date.now() }
    const updated: CommentThread = {
      ...thread,
      deliveries: [...thread.deliveries, record],
      activeDeliveryId: deliveryId,
    }
    this.turnEndedFlags.delete(thread.threadId)
    threads[idx] = updated
    this.save(scopeSessionId, threads)
    const reject = (reason: string): void => {
      const receipt: DeliveryReceipt = {
        sessionId: thread.sessionId,
        threadId: thread.threadId,
        deliveryId,
        status: 'rejected',
        reason,
      }
      const done = this.receiptSink !== undefined
        ? this.receiptSink(receipt)
        : this.onDeliveryReceipt(receipt)
      void Promise.resolve(done)
        .catch(() => undefined)
        .finally(() => {
          this.inFlightSends.delete(deliveryId)
        })
    }
    this.inFlightSends.add(deliveryId)
    void this.sendDelivery(thread.sessionId, block, deliveryId).then(
      (sent) => {
        if (!sent.ok) {
          reject(sent.reason)
          return
        }
        // 发送已确认受理：落 dispatched 标记，重启后不被当作发送未确认的崩溃残留。
        // 回写经 per-session mutation 队列入口（sink → CommentService.markDispatched）：
        // 裸 load+save 会插入并发 execute 的 load/save 间隙（如 add 的 revisionOf await 点），
        // 陈旧覆盖丢 dispatched 标记（存储写同序不变量）。
        const done = this.markDispatchedSink !== undefined
          ? this.markDispatchedSink(scopeSessionId, thread.threadId, deliveryId)
          : this.markDispatched(scopeSessionId, thread.threadId, deliveryId)
        void Promise.resolve(done)
          .catch(() => undefined)
          .finally(() => {
            this.inFlightSends.delete(deliveryId)
          })
      },
      (e: unknown) => {
        reject(e instanceof Error ? e.message : String(e))
      },
    )
    return { accepted: { threadId: thread.threadId, deliveryId } }
  }

  async execute(command: CommentCommand): Promise<CommentCommandResult> {
    const scopeSessionId = command.key.sessionId
    let threads: CommentThread[]
    try {
      threads = this.load(scopeSessionId)
    } catch (e) {
      if (e instanceof CommentsStoreCorruptError) return this.corruptResult(scopeSessionId)
      if (e instanceof SessionDeletedError) return { error: commentError('session_not_found', e.message) }
      throw e
    }
    const idx = command.type === 'add' ? -1 : threads.findIndex((t) => t.threadId === command.threadId)
    if (command.type === 'add') {
      const key = command.key
      const now = Date.now()
      const baseRevision = await this.revisionOf(key)
      const thread: CommentThread = {
        ...key,
        threadId: `th-${randomUUID()}`,
        anchor: command.anchor,
        baseRevision,
        body: command.body,
        author: 'user',
        state: 'open',
        replies: [],
        deliveries: [],
        activeDeliveryId: null,
        createdAt: now,
      }
      threads.push(thread)
      this.save(scopeSessionId, threads)
      return { thread }
    }
    if (idx === -1) {
      for (const other of this.knownSessions) {
        if (other === scopeSessionId) continue
        try {
          const otherThreads = this.load(other)
          if (otherThreads.some((t) => t.threadId === command.threadId)) {
            return { error: commentError('ownership_mismatch', RECOVER_OWNERSHIP) }
          }
        } catch {
          // 其它会话 store 损坏不影响当前会话的归属判定（失败隔离）
          void 0
        }
      }
      return { error: commentError('thread_not_found', '线程不存在：先 comment.list 获取最新线程清单') }
    }
    let thread = threads[idx]!
    const ownErr = this.ownCheck(thread, command.key)
    if (ownErr !== null) return ownErr

    switch (command.type) {
      case 'reply': {
        const updated: CommentThread = {
          ...thread,
          replies: [...thread.replies, { replyId: `rp-${randomUUID()}`, author: 'user', body: command.body, at: Date.now() }],
        }
        threads[idx] = updated
        this.save(scopeSessionId, threads)
        return { thread: updated }
      }
      case 'action': {
        if (command.actionId === 'resend') {
          if (thread.state !== 'applying') {
            return { error: commentError('invalid_transition', RECOVER_INVALID_TRANSITION) }
          }
          return this.startDelivery(thread, threads, idx, scopeSessionId)
        }
        const map: Record<string, 'accept' | 'resolve' | 'reopen'> = {
          accept: 'accept',
          resolve: 'resolve',
          reopen: 'reopen',
        }
        const event = map[command.actionId]
        if (event === undefined) {
          return { error: commentError('invalid_transition', `未知动作 ${command.actionId}：可用动作见 view().actions`) }
        }
        if (event === 'accept' && thread.state !== 'needs_review') {
          return { error: commentError('invalid_transition', RECOVER_INVALID_TRANSITION) }
        }
        if (!this.canTransition(thread, event)) {
          return { error: commentError('invalid_transition', RECOVER_INVALID_TRANSITION) }
        }
        thread = this.transition(thread, event)
        if (event === 'resolve') {
          thread = { ...thread, activeDeliveryId: null }
          this.turnEndedFlags.delete(thread.threadId)
        }
        threads[idx] = thread
        this.save(scopeSessionId, threads)
        return { thread }
      }
      case 'respond': {
        if (thread.state !== 'applying') {
          return { error: commentError('invalid_transition', RECOVER_INVALID_TRANSITION) }
        }
        const event = command.verdict === 'adopted' ? 'respond_adopted' : 'respond_rejected'
        thread = this.transition(thread, event)
        const note = (command.note ?? '').trim()
        const replies = note === ''
          ? thread.replies
          : [...thread.replies, { replyId: `rp-${randomUUID()}`, author: 'agent' as const, body: note, at: Date.now() }]
        thread = {
          ...thread,
          replies,
          ...(command.verdict === 'rejected' ? { activeDeliveryId: null } : {}),
        }
        this.turnEndedFlags.delete(thread.threadId)
        threads[idx] = thread
        this.save(scopeSessionId, threads)
        return { thread }
      }
      case 'deliver':
      case 'resend': {
        // deliver 只允许 open 态（applying 态重发走 resend）；resend 在 open 态等价 deliver（CM12）
        const okState = command.type === 'resend'
          ? thread.state === 'applying' || thread.state === 'open'
          : thread.state === 'open'
        if (!okState) {
          return { error: commentError('invalid_transition', RECOVER_INVALID_TRANSITION) }
        }
        return this.startDelivery(thread, threads, idx, scopeSessionId)
      }
    }
  }

  async onDeliveryReceipt(receipt: DeliveryReceipt): Promise<void> {
    const sid = receipt.sessionId
    let threads: CommentThread[]
    try {
      threads = this.load(sid)
    } catch (e) {
      if (e instanceof CommentsStoreCorruptError) throw Object.assign(new Error(e.message), { code: 'comments_store_corrupt' })
      throw e
    }
    const idx = threads.findIndex((t) => t.threadId === receipt.threadId)
    if (idx === -1) {
      logger.warn('[comment] receipt for unknown thread', {
        sessionId: receipt.sessionId,
        threadId: receipt.threadId,
        deliveryId: receipt.deliveryId,
      })
      return
    }
    let thread = threads[idx]!
    const recIdx = thread.deliveries.findIndex((d) => d.deliveryId === receipt.deliveryId)
    if (recIdx === -1) {
      logger.warn('[comment] receipt for unknown deliveryId', {
        sessionId: receipt.sessionId,
        threadId: receipt.threadId,
        deliveryId: receipt.deliveryId,
      })
      return
    }
    const rec = thread.deliveries[recIdx]!
    const keyFields = { sessionId: receipt.sessionId, providerId: thread.providerId, artifactId: thread.artifactId, threadId: receipt.threadId, deliveryId: receipt.deliveryId }
    let updatedRecord
    try {
      const at = Date.now()
      const event = receipt.status === 'delivered'
        ? { type: 'receipt_delivered' as const, at }
        : receipt.status === 'rejected'
          ? { type: 'receipt_rejected' as const, at, ...(receipt.reason !== undefined ? { reason: receipt.reason } : {}) }
          : { type: 'receipt_cancelled' as const, at, ...(receipt.reason !== undefined ? { reason: receipt.reason } : {}) }
      updatedRecord = transitionDeliveryRecord(rec, event)
    } catch (e) {
      if ((e as { code?: string }).code === 'delivery_conflict') {
        logger.warn('[comment] delivery receipt conflict (delivery_conflict)', { ...keyFields, current: rec.status, incoming: receipt.status })
      }
      throw e
    }
    if (updatedRecord === rec) {
      logger.info('[comment] delivery receipt idempotent hit', { ...keyFields, status: receipt.status })
      return
    }
    const deliveries = [...thread.deliveries]
    deliveries[recIdx] = updatedRecord
    thread = { ...thread, deliveries }
    const isActive = thread.activeDeliveryId === receipt.deliveryId
    if (isActive) {
      if (receipt.status === 'delivered') {
        if (thread.state === 'open') {
          thread = { ...this.transition(thread, 'delivered'), activeDeliveryId: receipt.deliveryId }
        }
      } else {
        // rejected / cancelled：仍 open，清 active
        thread = { ...thread, activeDeliveryId: null }
      }
    } else {
      logger.info('[comment] non-active receipt recorded only', { ...keyFields, status: receipt.status })
    }
    threads[idx] = thread
    this.save(sid, threads)
    // 投递回执审计：受理并落库一条（含状态转移结果与原因码；幂等命中 / 冲突拒绝见上方 info/warn）
    logger.info('[comment] delivery receipt applied', {
      ...keyFields,
      status: receipt.status,
      reason: receipt.reason,
      state: thread.state,
    })
  }

  async onTurnEnded(sessionId: string): Promise<void> {
    let threads: CommentThread[]
    try {
      threads = this.load(sessionId)
    } catch (e) {
      if (e instanceof CommentsStoreCorruptError) return
      throw e
    }
    for (const t of threads) {
      if (t.state === 'applying') this.turnEndedFlags.add(t.threadId)
    }
  }

  /**
   * dispatched 标记回写（宿主经 CommentService.markDispatched 在 per-session mutation
   * 队列步内调——存储写同序）：load→改→save 与并发 execute 步串行化。会话已删 /
   * 存储不可写时跳过（不影响已受理事实），失败可见。
   */
  async markDispatched(sessionId: string, threadId: string, deliveryId: string): Promise<void> {
    try {
      const threads = this.load(sessionId)
      const i = threads.findIndex((t) => t.threadId === threadId)
      if (i === -1) return
      const t = threads[i]!
      if (!t.deliveries.some((d) => d.deliveryId === deliveryId && d.dispatched !== true)) return
      threads[i] = {
        ...t,
        deliveries: t.deliveries.map((d) =>
          d.deliveryId === deliveryId ? transitionDeliveryRecord(d, { type: 'dispatched' }) : d,
        ),
      }
      this.save(sessionId, threads)
    } catch (e) {
      logger.warn('[comment] dispatched mark skipped', {
        sessionId,
        threadId,
        deliveryId,
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }
}

