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
import { CommentsStoreCorruptError, DesignCommentsStore, SessionDeletedError, type CommentsFs } from './store'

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
  private revisionOf: (key: ArtifactKey) => Promise<string>
  private readonly turnEndedFlags = new Set<string>()
  private readonly knownSessions = new Set<string>()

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

  private load(sessionId: string): CommentThread[] {
    return this.storeFor(sessionId).load()
  }

  private save(sessionId: string, threads: CommentThread[]): void {
    this.storeFor(sessionId).save(threads)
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
    const pendingResponse = state === 'applying'
    const latest = thread.deliveries[thread.deliveries.length - 1]
    const active = thread.activeDeliveryId
      ? thread.deliveries.find((d) => d.deliveryId === thread.activeDeliveryId) ?? null
      : null
    let badgeKey = '待发送'
    if (state === 'resolved') badgeKey = '已解决'
    else if (state === 'needs_review') badgeKey = '待复核'
    // 受理后未回执 = 投递中（即使线程已在 applying 的 resend 新周期，徽标指向新投递）；
    // delivered 回执后 active.status=delivered 才落回 applying 的「待响应」。
    else if (active?.status === 'accepted') badgeKey = '投递中'
    else if (state === 'applying') badgeKey = '待响应'
    else if (latest !== undefined && (latest.status === 'rejected' || latest.status === 'cancelled')) {
      badgeKey = latest.status === 'rejected' ? '投递被拒' : '已取消'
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
   * 投递受理：单活跃投递（open 态已有 accepted 投递 → deliver_in_progress 拒绝）；
   * 受理即落 accepted 记录 + activeDeliveryId，下游发送异步（挂起不占死 per-session 队列），
   * 发送失败经回执入口转 rejected。
   */
  private startDelivery(
    thread: CommentThread,
    threads: CommentThread[],
    idx: number,
    scopeSessionId: string,
    allowWhileAccepted: boolean,
  ): CommentCommandResult {
    if (!allowWhileAccepted && thread.state === 'open') {
      const active = thread.activeDeliveryId !== null
        ? thread.deliveries.find((d) => d.deliveryId === thread.activeDeliveryId)
        : undefined
      if (active?.status === 'accepted') {
        return { error: commentError('deliver_in_progress', '该线程已有进行中的投递：等待回执送达，或待回执后 resend') }
      }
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
      if (this.receiptSink !== undefined) {
        void this.receiptSink(receipt).catch(() => undefined)
      } else {
        void this.onDeliveryReceipt(receipt).catch(() => undefined)
      }
    }
    void this.sendDelivery(thread.sessionId, block, deliveryId).then(
      (sent) => {
        if (!sent.ok) reject(sent.reason)
      },
      (e: unknown) => reject(e instanceof Error ? e.message : String(e)),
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
          return this.startDelivery(thread, threads, idx, scopeSessionId, true)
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
        if (thread.state !== 'open' && thread.state !== 'applying') {
          return { error: commentError('invalid_transition', RECOVER_INVALID_TRANSITION) }
        }
        return this.startDelivery(thread, threads, idx, scopeSessionId, command.type === 'resend')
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
      console.warn(`[comment] receipt for unknown thread sid=${receipt.sessionId} thread=${receipt.threadId}`)
      return
    }
    let thread = threads[idx]!
    const recIdx = thread.deliveries.findIndex((d) => d.deliveryId === receipt.deliveryId)
    if (recIdx === -1) {
      console.warn(`[comment] receipt for unknown deliveryId sid=${receipt.sessionId} delivery=${receipt.deliveryId}`)
      return
    }
    const rec = thread.deliveries[recIdx]!
    if (rec.status === receipt.status) {
      console.info(`[comment] delivery receipt idempotent hit sid=${receipt.sessionId} delivery=${receipt.deliveryId} status=${receipt.status}`)
      return
    }
    if (rec.status !== 'accepted') {
      console.warn(
        `[comment] delivery_conflict sid=${receipt.sessionId} thread=${receipt.threadId} delivery=${receipt.deliveryId} current=${rec.status} incoming=${receipt.status}`,
      )
      throw Object.assign(new Error(`delivery_conflict: ${rec.status} -> ${receipt.status}`), { code: 'delivery_conflict' })
    }
    const updatedRecord = {
      ...rec,
      status: receipt.status,
      ...(receipt.reason !== undefined ? { reason: receipt.reason } : {}),
      at: Date.now(),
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
      console.info(`[comment] non-active receipt recorded only sid=${receipt.sessionId} delivery=${receipt.deliveryId}`)
    }
    threads[idx] = thread
    this.save(sid, threads)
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
}

