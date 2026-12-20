/**
 * CommentService —— runtime 评论域编排：
 * - adapter 路由（按 providerId；不存在 → adapter_not_registered）
 * - per-session mutation 队列（Promise 链 + 队列步内状态复核）
 * - execute / onDeliveryReceipt / onTurnEnded / 生产回执桥全部入队
 * - 投递两阶段（accepted = sendMessage 同步回执 clientUuid；delivered/rejected 经桥层回执）
 */
import {
  COMMENT_ERROR_CODES,
  commentError,
  parseCommentDeliveryIds,
  type ArtifactKey,
  type CommentAdapter,
  type CommentCommand,
  type CommentCommandResult,
  type CommentErrorCode,
  type CommentThread,
  type DeliveryReceipt,
  type ProviderId,
  type ThreadView,
} from '@zhushanwen/extension-protocol'
import { logger } from '../../infra/logger.js'

export type CommentListResult = {
  threads: CommentThread[]
  views: Record<string, ThreadView>
}

export type InjectReceiptResult = { ok: true } | { ok: false; error: { code: string; recover: string } }

export class CommentService {
  private readonly adapters = new Map<ProviderId, CommentAdapter>()
  private readonly chains = new Map<string, Promise<unknown>>()
  private onChanged: ((sessionId: string) => void) | undefined

  setOnChanged(cb: (sessionId: string) => void): void {
    this.onChanged = cb
  }

  private notifyChanged(sessionId: string): void {
    try {
      this.onChanged?.(sessionId)
    } catch {
      // 变更通知 best-effort（广播失败不影响事务结果）
      void 0
    }
  }

  /**
   * A6 变化检测基准：广播前的全量状态签名（threads+views 序列化）。广播每次触发 renderer
   * 全量 comment.list + 派生重算 + 锚点解析——无变化的广播是纯放大（如无 applying 线程时
   * 的 turn-end）。签名读经 adapter 内存副本（A5 memo）零磁盘 IO；序列化键序由「同源数据
   * 两次构造同形」保证（adapter/视图均为同构 spread/map 构造，无运行时键序漂移源）。
   */
  private async stateSignature(sessionId: string): Promise<string> {
    const res = await this.list(sessionId)
    return JSON.stringify(res)
  }

  /** 变了才广播（A6）：签名不同 = 线程/视图真变。存储损坏等错误差异也计入签名（error
   *  字段在 list 结果内，进入/退出错误态的边沿不丢广播）。 */
  private notifyChangedIfMutated(sessionId: string, before: string, after: string): void {
    if (after !== before) this.notifyChanged(sessionId)
  }

  registerAdapter(adapter: CommentAdapter): void {
    this.adapters.set(adapter.providerId, adapter)
  }

  getAdapter(providerId: ProviderId): CommentAdapter | undefined {
    return this.adapters.get(providerId)
  }

  private enqueue<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(sessionId) ?? Promise.resolve()
    const run = prev.catch(() => undefined).then(() => fn())
    this.chains.set(sessionId, run)
    void run.then(
      () => this.release(sessionId, run),
      () => this.release(sessionId, run),
    )
    return run
  }

  private release(sessionId: string, run: Promise<unknown>): void {
    if (this.chains.get(sessionId) === run) this.chains.delete(sessionId)
  }

  async list(sessionId: string, key?: ArtifactKey): Promise<CommentListResult & { error?: { code: string; recover: string } }> {
    const threads: CommentThread[] = []
    const views: Record<string, ThreadView> = {}
    let error: { code: string; recover: string } | undefined
    const targets = key !== undefined
      ? ([this.adapters.get(key.providerId)].filter((a): a is CommentAdapter => a !== undefined))
      : [...this.adapters.values()]
    for (const adapter of targets) {
      try {
        const list = await adapter.list(sessionId, key)
        for (const t of list) {
          threads.push(t)
          views[t.threadId] = adapter.view(t)
        }
      } catch (e) {
        const code = (e as { code?: string })?.code ?? 'comments_store_corrupt'
        error = { code, recover: `评论存储读取失败（${e instanceof Error ? e.message : String(e)}）：修复或删除损坏的 comments.json 后重试` }
      }
    }
    return { threads, views, ...(error !== undefined ? { error } : {}) }
  }

  execute(sessionId: string, command: CommentCommand): Promise<CommentCommandResult> {
    // 作用域单一源：payload.sessionId 是唯一权威；key.sessionId 分叉 = ownership_mismatch 零写入零发送
    if (command.key.sessionId !== sessionId) {
      return Promise.resolve({
        error: commentError('ownership_mismatch', '评论命令的 key.sessionId 与会话不一致：核对 ArtifactKey 后重试'),
      })
    }
    return this.enqueue(sessionId, async () => {
      const adapter = this.adapters.get(command.key.providerId)
      if (adapter === undefined) {
        return { error: commentError('adapter_not_registered', `providerId=${command.key.providerId} 无评论适配器：核对 ArtifactKey 后重试`) }
      }
      try {
        const before = await this.stateSignature(sessionId)
        const result = await adapter.execute(command)
        // 状态转移审计（事务边界单点，覆盖全部命令成败；载荷含 ArtifactKey + threadId + 原因码）
        logger.info('[comment] execute', {
          sessionId,
          providerId: command.key.providerId,
          artifactId: command.key.artifactId,
          command: command.type,
          threadId: 'threadId' in command ? command.threadId : undefined,
          outcome: 'error' in result ? result.error.code : 'accepted' in result ? 'accepted' : 'applied',
        })
        // A6：同态幂等 / 无效转移等无写入结果不再广播（renderer 侧 execute 回执自会刷新自身）
        this.notifyChangedIfMutated(sessionId, before, await this.stateSignature(sessionId))
        return result
      } catch (e) {
        // 封闭词表是契约（面板 / agent 按 code 分支）：词表内领域错误照旧透传；意外错误
        // （fs EACCES 等裸 errno / 无 code）不外泄裸 errno 充当 code——包装为词表内
        // comments_store_corrupt，原始 errno/message 并入 recover 供排查（ADR-0122 ⑥）。
        const raw = (e ?? {}) as { code?: unknown; errno?: unknown }
        const message = e instanceof Error ? e.message : String(e)
        const rawCode = typeof raw.code === 'string' ? raw.code : undefined
        if (rawCode !== undefined && (COMMENT_ERROR_CODES as readonly string[]).includes(rawCode)) {
          return { error: { code: rawCode as CommentErrorCode, recover: message } }
        }
        const origin = rawCode !== undefined ? ` errno=${rawCode}` : raw.errno !== undefined ? ` errno=${String(raw.errno)}` : ''
        return { error: { code: 'comments_store_corrupt', recover: `${message}${origin}` } }
      }
    })
  }

  /**
   * dispatched 标记回写入口（投递发送受理后的异步回调经此入队）：与并发 execute /
   * 回执步同一 per-session mutation 队列串行化（存储写同序不变量，M-01）——裸 load+save
   * 会插入队列步的 load/save 间隙丢标记，重启后被误判 send_unconfirmed。
   */
  markDispatched(providerId: ProviderId, sessionId: string, threadId: string, deliveryId: string): Promise<void> {
    return this.enqueue(sessionId, async () => {
      await this.adapters.get(providerId)?.markDispatched?.(sessionId, threadId, deliveryId)
    })
  }

  /** 生产回执桥：delivered/rejected 回执（来自 onSettled / onDeliveryFailure）。 */
  onDeliveryReceipt(receipt: DeliveryReceipt): Promise<InjectReceiptResult> {
    return this.enqueue(receipt.sessionId, async () => {
      const before = await this.stateSignature(receipt.sessionId)
      const adapter = await this.findAdapterForThread(receipt.sessionId, receipt.threadId)
      if (adapter === undefined) {
        logger.warn('[comment] receipt no adapter', { sessionId: receipt.sessionId, threadId: receipt.threadId, deliveryId: receipt.deliveryId })
        return { ok: true }
      }
      const res = await this.deliverToAdapter(adapter, receipt)
      // A6：幂等回执 / 冲突拒绝（状态未变）不再广播
      this.notifyChangedIfMutated(receipt.sessionId, before, await this.stateSignature(receipt.sessionId))
      return res
    })
  }

  private async deliverToAdapter(adapter: CommentAdapter, receipt: DeliveryReceipt): Promise<InjectReceiptResult> {
    try {
      await adapter.onDeliveryReceipt(receipt)
      return { ok: true }
    } catch (e) {
      const code = (e as { code?: string })?.code ?? 'invalid_transition'
      logger.warn('[comment] receipt rejected', {
        sessionId: receipt.sessionId,
        threadId: receipt.threadId,
        deliveryId: receipt.deliveryId,
        code,
      })
      return {
        ok: false,
        error: { code, recover: e instanceof Error ? e.message : String(e) },
      }
    }
  }

  private async findAdapterForThread(sessionId: string, threadId: string): Promise<CommentAdapter | undefined> {
    for (const adapter of this.adapters.values()) {
      try {
        const t = await adapter.get(sessionId, threadId)
        if (t !== null) return adapter
      } catch {
        // corrupt store：继续尝试其它 adapter（单 adapter 损坏不阻断路由）
        continue
      }
    }
    return undefined
  }

  private async findDeliveryOwner(sessionId: string, deliveryId: string): Promise<{ adapter: CommentAdapter; thread: CommentThread } | null> {
    for (const adapter of this.adapters.values()) {
      try {
        const threads = await adapter.list(sessionId)
        for (const t of threads) {
          if (t.deliveries.some((d) => d.deliveryId === deliveryId)) return { adapter, thread: t }
        }
      } catch {
        // 读取失败继续扫描其它 adapter（失败隔离）
        continue
      }
    }
    return null
  }

  /** onSettled 文本回查（delivered / 非 checked rejected）：按评论块裸标记恢复 deliveryId。 */
  onSettledText(sessionId: string, text: string, outcome: 'delivered' | 'rejected', reason?: string): Promise<void> {
    const ids = parseCommentDeliveryIds(text)
    if (ids.length === 0) return Promise.resolve()
    return this.enqueue(sessionId, async () => {
      const before = await this.stateSignature(sessionId)
      for (const deliveryId of ids) {
        const owner = await this.findDeliveryOwner(sessionId, deliveryId)
        if (owner === null) {
          logger.warn('[comment] settled receipt no owner', { sessionId, deliveryId })
          continue
        }
        const receipt: DeliveryReceipt = {
          sessionId,
          threadId: owner.thread.threadId,
          deliveryId,
          status: outcome,
          ...(reason !== undefined ? { reason } : {}),
        }
        await this.deliverToAdapter(owner.adapter, receipt)
      }
      // A6：settled 文本未命中任何线程 / 幂等回执时不广播
      this.notifyChangedIfMutated(sessionId, before, await this.stateSignature(sessionId))
    })
  }

  /** checked 路径 onDeliveryFailure 桥（持有 deliveryId，不经文本回查）。 */
  onDeliveryRejected(sessionId: string, deliveryId: string, reason: string): Promise<void> {
    return this.enqueue(sessionId, async () => {
      const before = await this.stateSignature(sessionId)
      const owner = await this.findDeliveryOwner(sessionId, deliveryId)
      if (owner === null) return
      await this.deliverToAdapter(owner.adapter, {
        sessionId,
        threadId: owner.thread.threadId,
        deliveryId,
        status: 'rejected',
        reason,
      })
      this.notifyChangedIfMutated(sessionId, before, await this.stateSignature(sessionId))
    })
  }

  /** run 级结束（agent_settled）→ onTurnEnded 入队（只提供事实、不自动转态）。A6：无
   *  applying 线程时 turnEndedFlags/views 均不变 → 签名同 → 不广播（CM5 的 mustRespond
   *  视图变化属真变化，签名不同照常广播，不丢）。 */
  onTurnEnded(sessionId: string): Promise<void> {
    return this.enqueue(sessionId, async () => {
      const before = await this.stateSignature(sessionId)
      for (const adapter of this.adapters.values()) {
        try {
          await adapter.onTurnEnded(sessionId)
        } catch (e) {
          // best-effort：单 adapter onTurnEnded 失败只留痕，不阻断其它 adapter
          logger.warn('[comment] onTurnEnded failed', { providerId: adapter.providerId, sessionId, error: e instanceof Error ? e.message : String(e) })
        }
      }
      this.notifyChangedIfMutated(sessionId, before, await this.stateSignature(sessionId))
    })
  }

  /** 非打包态测试钩子：把回执投入与生产桥接同一 onDeliveryReceipt 入队入口。 */
  injectDeliveryReceipt(sessionId: string, receipt: DeliveryReceipt): Promise<InjectReceiptResult> {
    return this.onDeliveryReceipt({ ...receipt, sessionId })
  }
}
