/**
 * HostDialogQueue —— 每个 rootSessionId 一条串行真人对话框队列（runtime 应用层设施）。
 *
 * 边界（议题 3 / §7.4-3）：
 * - 只收真 dialog（ui.select/confirm/input/editor、ui.form、plan.review、
 *   permission.approval、scheduler.create）；
 * - canvas.* 是纯机器 RPC 已移出队列；ui.notify / gui.widget_set 不串行不进队列；
 * - 队列项与 pending 纯内存不持久、不重启恢复；
 * - 只有成为 current 的请求才登记 pending UI / 广播 extension.dialog。
 * - 旧链（marker / host/askUser）保持原队列；两边共享 rootSessionId 互斥检查，
 *   不互相调用入队函数（防跨进程互等队首）。
 */
import { ChannelRpcError } from '@zhushanwen/extension-protocol/host-bridge'
import type { BridgeActor } from '@zhushanwen/extension-protocol/host-bridge'
import { ExtensionTimeoutManager } from './extension-timeout-manager.js'

export type DialogTask = {
  requestId: string
  rootSessionId: string
  originProcessInstanceId: string
  actor: BridgeActor
  method: string
  payload: unknown
  /** 成为 current 时执行（登记 pending UI + 广播 + 等 renderer 作答） */
  present: () => Promise<unknown>
  signal: AbortSignal
  /**
   * MF-5：current 被取消/断连时的联动结算钩子（摘挂起单表条目 + respond(null) 或统一
   * 失效链）——由登记方（host-bridge-methods/server）注入；无钩子的旧形态任务只结算
   * 队列 promise。
   */
  onCurrentCancelled?: () => void
}

type QueueItem = {
  task: DialogTask
  resolve: (value: unknown) => void
  reject: (err: unknown) => void
  state: 'queued' | 'current' | 'settled'
  onAbort?: () => void
}

function cancelledError(task: DialogTask, outcome: 'not_sent' | 'unknown'): ChannelRpcError {
  return new ChannelRpcError({
    code: 'cancelled',
    message: `dialog cancelled (${task.method})`,
    method: task.method,
    requestId: task.requestId,
    outcome,
  })
}

export class HostDialogQueue {
  private queues = new Map<string, QueueItem[]>()
  private currents = new Map<string, QueueItem>()
  /** pump 重入保护（enqueue 边沿与摘除边沿可能并发触发同一 root）。 */
  private pumping = new Set<string>()
  /**
   * MF-10 双向互斥的外部占位（旧链登记口 occupy、摘除口 release）：旧链 dialog
   * 在本队列无 current 时也需要占住 root（防 bridge pump 在旧链展示期 pop 新项）；
   * 计数形态允许同 root 多个 holder（不同 requestId 的旧链 dialog 理论上串行，
   * 计数只作安全冗余）。
   */
  private externalHolders = new Map<string, Set<string>>()
  /** root 空闲边沿订阅（MF-10：旧链挂起 dialog 等 bridge current 让位后登记广播）。 */
  private freeWaiters = new Map<string, Set<() => void>>()
  /**
   * 跨队列互斥数据源（构造注入）：该 root 在挂起单表的条数（含旧链 marker 请求与
   * 其他来源）；>0 = 旧链已有挂起 dialog，本队列不 present（防同 root 双框）。
   */
  private readonly pendingCountOf: (rootSessionId: string) => number
  /** 摘除边沿订阅（事件驱动；旧链摘除后解除互斥等待，无轮询无 timer）。 */
  private readonly onPendingSettled: (rootSessionId: string, cb: () => void) => () => void

  constructor(options: {
    pendingCountOf?: (rootSessionId: string) => number
    onPendingSettled?: (rootSessionId: string, cb: () => void) => () => void
  } = {}) {
    this.pendingCountOf = options.pendingCountOf ?? (() => 0)
    this.onPendingSettled = options.onPendingSettled ?? (() => () => {})
  }

  /** 入队；返回该 dialog 的作答结果。 */
  enqueue(task: DialogTask): Promise<unknown> {
    // MF-5：pre-aborted signal 不入队（直接按取消结算，不产生幽灵排队项）。
    if (task.signal.aborted) {
      return Promise.reject(cancelledError(task, 'not_sent'))
    }
    return new Promise<unknown>((resolve, reject) => {
      const item: QueueItem = { task, resolve, reject, state: 'queued' }
      let queue = this.queues.get(task.rootSessionId)
      if (queue === undefined) {
        queue = []
        this.queues.set(task.rootSessionId, queue)
      }
      queue.push(item)
      const onAbort = (): void => {
        this.cancelItem(task.requestId, 'local abort')
      }
      item.onAbort = onAbort
      task.signal.addEventListener('abort', onAbort, { once: true })
      this.pump(task.rootSessionId)
    })
  }

  /** 当前正在展示的 requestId（root 维度）；无则 undefined。 */
  currentOf(rootSessionId: string): string | undefined {
    return this.currents.get(rootSessionId)?.task.requestId
  }

  /**
   * MF-10 双向互斥：旧链登记口占位（发布弹窗前原子占住 root，防 bridge pump 在旧链
   * 展示期 pop 新项）；返回 release 闭包（摘除口调用——计数回落 + 触发 root 空闲边沿）。
   * 幂等释放（重复 release 同 holder 无副作用）。
   */
  occupyExternal(rootSessionId: string, holder: string): () => void {
    let holders = this.externalHolders.get(rootSessionId)
    if (holders === undefined) {
      holders = new Set()
      this.externalHolders.set(rootSessionId, holders)
    }
    holders.add(holder)
    let released = false
    return () => {
      if (released) return
      released = true
      const set = this.externalHolders.get(rootSessionId)
      if (set !== undefined) {
        set.delete(holder)
        if (set.size === 0) this.externalHolders.delete(rootSessionId)
      }
      this.notifyRootFreeIfIdle(rootSessionId)
      this.wakeMutualExclusionWaiters(rootSessionId)
    }
  }

  /** 外部占位计数（诊断/测试；>0 = 旧链 dialog 占住 root）。 */
  externalCountOf(rootSessionId: string): number {
    return this.externalHolders.get(rootSessionId)?.size ?? 0
  }

  /**
   * root 是否忙（bridge current ∨ 队列待弹项 ∨ 外部占位）。旧链登记口在 busy 时不
   * 广播，挂起等 onRootFree 边沿（MF-10 双向互斥的旧链侧）。
   */
  busyOf(rootSessionId: string): boolean {
    return (
      this.currents.has(rootSessionId) ||
      (this.queues.get(rootSessionId)?.length ?? 0) > 0 ||
      this.externalCountOf(rootSessionId) > 0
    )
  }

  /**
   * root 空闲边沿（current 让位 + 队列空 + 无外部占位；持续订阅——每次空闲边沿均触发，
   * 消费方按需消费：server 挂起队列逐条补投即依赖同一订阅被多次唤醒）。
   */
  onRootFree(rootSessionId: string, cb: () => void): () => void {
    let set = this.freeWaiters.get(rootSessionId)
    if (set === undefined) {
      set = new Set()
      this.freeWaiters.set(rootSessionId, set)
    }
    set.add(cb)
    return () => {
      set.delete(cb)
      if (set.size === 0) this.freeWaiters.delete(rootSessionId)
    }
  }

  /** 队列中（含 current）条数。 */
  sizeOf(rootSessionId: string): number {
    const queue = this.queues.get(rootSessionId)
    return (queue?.length ?? 0) + (this.currents.has(rootSessionId) ? 1 : 0)
  }

  /** 孙进程退出：只取消该来源的请求，不误伤主 pi 与兄弟子代理。 */
  cancelByOrigin(originProcessInstanceId: string): number {
    let cancelled = 0
    for (const root of [...this.queues.keys()]) {
      for (const item of [...(this.queues.get(root) ?? [])]) {
        if (item.task.originProcessInstanceId === originProcessInstanceId) {
          if (this.cancelItem(item.task.requestId, 'origin closed')) cancelled++
        }
      }
    }
    for (const item of [...this.currents.values()]) {
      if (item.task.originProcessInstanceId === originProcessInstanceId) {
        if (this.cancelItem(item.task.requestId, 'origin closed')) cancelled++
      }
    }
    return cancelled
  }

  /** 根会话销毁：取消该 root 下全部主/孙请求。 */
  cancelByRoot(rootSessionId: string): number {
    const queue = this.queues.get(rootSessionId) ?? []
    let cancelled = 0
    for (const item of [...queue]) {
      if (this.cancelItem(item.task.requestId, 'root destroyed')) cancelled++
    }
    const current = this.currents.get(rootSessionId)
    if (current !== undefined && this.cancelItem(current.task.requestId, 'root destroyed')) cancelled++
    return cancelled
  }

  /** 取消单个请求（renderer 作答 / 失效链 / abort 共用）。 */
  cancelItem(requestId: string, _reason: string): boolean {
    for (const [root, queue] of this.queues) {
      const idx = queue.findIndex((i) => i.task.requestId === requestId)
      if (idx >= 0) {
        const [item] = queue.splice(idx, 1)
        this.settle(item, () => item.reject(cancelledError(item.task, 'not_sent')))
        this.cleanupRoot(root)
        return true
      }
    }
    for (const [root, item] of this.currents) {
      if (item.task.requestId === requestId) {
        // MF-5：current 取消联动——先经钩子结算 present 侧事实（摘挂起单表 + respond(null)
        // / 失效帧），再结算队列 promise 并推进 pump。单一结算入口，队列与挂起表不再出现
        // 「队列说 settled、屏幕说还活着」的双事实源。
        try {
          item.task.onCurrentCancelled?.()
        } finally {
          this.settle(item, () => item.reject(cancelledError(item.task, 'unknown')))
          this.currents.delete(root)
          this.notifyRootFreeIfIdle(root)
          this.pump(root)
        }
        return true
      }
    }
    return false
  }

  /** 按来源取消（MF-5：桥接组合根在连接断开时调用，收尸该来源的 current/queued 项）。 */
  cancelByOriginIfPresent(originProcessInstanceId: string): number {
    return this.cancelByOrigin(originProcessInstanceId)
  }

  /** 全部取消（runtime shutdown / 断连结算）。 */
  cancelAll(): void {
    for (const root of [...this.currents.keys()]) this.cancelByRoot(root)
    for (const root of [...this.queues.keys()]) this.cancelByRoot(root)
  }

  private pump(rootSessionId: string): void {
    if (this.currents.has(rootSessionId) || this.pumping.has(rootSessionId)) return
    this.pumping.add(rootSessionId)
    void this.pumpLoop(rootSessionId).finally(() => {
      this.pumping.delete(rootSessionId)
      // loop 退出可能留下可推进的队列（cancel 摘 current 后 pump 被占用期间入队等）；
      // 仅在确有余项且无 current 时重入，否则自旋（空转微任务风暴）。
      const queue = this.queues.get(rootSessionId)
      if (queue !== undefined && queue.length > 0 && !this.currents.has(rootSessionId)) {
        this.pump(rootSessionId)
      }
    })
  }

  private async pumpLoop(rootSessionId: string): Promise<void> {
    for (;;) {
      if (this.currents.has(rootSessionId)) return
      const queue = this.queues.get(rootSessionId)
      if (queue === undefined || queue.length === 0) {
        this.cleanupRoot(rootSessionId)
        this.notifyRootFreeIfIdle(rootSessionId)
        return
      }
      // 跨队列互斥（议题 3 + MF-10 双向）：挂起单表已有该 root 的挂起（旧链 marker 请求）
      // 或外部占位（旧链已展示 dialog）→ 本队列不 present，等摘除边沿后重查（事件驱动；
      // item 留队列，取消经 cancelItem 正常结算）。
      if (this.pendingCountOf(rootSessionId) > 0 || this.externalCountOf(rootSessionId) > 0) {
        await this.waitForMutualExclusionEdge(rootSessionId)
        continue
      }
      const item = queue.shift() as QueueItem
      item.state = 'current'
      this.currents.set(rootSessionId, item)
      try {
        const value = await item.task.present()
        this.settle(item, () => item.resolve(value))
      } catch (err) {
        this.settle(item, () => item.reject(err))
      }
      this.currents.delete(rootSessionId)
      this.notifyRootFreeIfIdle(rootSessionId)
    }
  }

  /**
   * 互斥等待（一次性订阅两源边沿：旧链摘除回调 + 外部占位 release；任一触发即重查，
   * resolve 即退订，无泄漏无轮询）。
   */
  private waitForMutualExclusionEdge(rootSessionId: string): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        off()
        resolve()
      }
      const offPending = this.onPendingSettled(rootSessionId, done)
      const offExternal = this.subscribeExternalRelease(rootSessionId, done)
      const off = (): void => {
        offPending()
        offExternal()
      }
    })
  }

  /** 外部占位 release 边沿（occupyExternal 的 release 闭包经此唤醒 waiter）。 */
  private externalReleaseWaiters = new Map<string, Set<() => void>>()

  private subscribeExternalRelease(rootSessionId: string, cb: () => void): () => void {
    let set = this.externalReleaseWaiters.get(rootSessionId)
    if (set === undefined) {
      set = new Set()
      this.externalReleaseWaiters.set(rootSessionId, set)
    }
    set.add(cb)
    return () => {
      set.delete(cb)
      if (set.size === 0) this.externalReleaseWaiters.delete(rootSessionId)
    }
  }

  private wakeMutualExclusionWaiters(rootSessionId: string): void {
    const set = this.externalReleaseWaiters.get(rootSessionId)
    if (set === undefined) return
    for (const cb of [...set]) cb()
  }

  /** root 空闲判定（无 current + 队列空 + 无外部占位）满足时 fire 一次性订阅者。 */
  private notifyRootFreeIfIdle(rootSessionId: string): void {
    if (this.busyOf(rootSessionId)) return
    const set = this.freeWaiters.get(rootSessionId)
    if (set === undefined) return
    for (const cb of [...set]) cb()
  }

  private settle(item: QueueItem, fn: () => void): void {
    if (item.state === 'settled') return
    item.state = 'settled'
    if (item.onAbort !== undefined) item.task.signal.removeEventListener('abort', item.onAbort)
    fn()
  }

  private cleanupRoot(rootSessionId: string): void {
    const queue = this.queues.get(rootSessionId)
    if (queue !== undefined && queue.length === 0) this.queues.delete(rootSessionId)
  }
}

/** 对话框域装配件：挂起 UI 单表 + bridge 串行队列（队列跨队列互斥数据源绑定同一 manager 实例）。 */
export type HostDialogBundle = {
  extensionTimeoutMgr: ExtensionTimeoutManager
  dialogQueue: HostDialogQueue
}

/**
 * 对话框域装配单点（组合根与轻量测试装配共用）：成对构造挂起单表与队列，避免两处
 * 分别接线导致「队列的互斥数据源」与「server 登记的挂起单表」不是同一实例。
 */
export function createHostDialogBundle(): HostDialogBundle {
  const extensionTimeoutMgr = new ExtensionTimeoutManager()
  return {
    extensionTimeoutMgr,
    dialogQueue: new HostDialogQueue({
      pendingCountOf: (rootSessionId) => extensionTimeoutMgr.sessionRequestCount(rootSessionId),
      onPendingSettled: (rootSessionId, cb) => extensionTimeoutMgr.onSettled(rootSessionId, cb),
    }),
  }
}
