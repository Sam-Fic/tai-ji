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

  /** 入队；返回该 dialog 的作答结果。 */
  enqueue(task: DialogTask): Promise<unknown> {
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
        this.settle(item, () => item.reject(cancelledError(item.task, 'unknown')))
        this.currents.delete(root)
        this.pump(root)
        return true
      }
    }
    return false
  }

  /** 全部取消（runtime shutdown / 断连结算）。 */
  cancelAll(): void {
    for (const root of [...this.currents.keys()]) this.cancelByRoot(root)
    for (const root of [...this.queues.keys()]) this.cancelByRoot(root)
  }

  private pump(rootSessionId: string): void {
    if (this.currents.has(rootSessionId)) return
    const queue = this.queues.get(rootSessionId)
    if (queue === undefined || queue.length === 0) {
      this.cleanupRoot(rootSessionId)
      return
    }
    const item = queue.shift() as QueueItem
    item.state = 'current'
    this.currents.set(rootSessionId, item)
    void (async () => {
      try {
        const value = await item.task.present()
        this.settle(item, () => item.resolve(value))
      } catch (err) {
        this.settle(item, () => item.reject(err))
      }
      this.currents.delete(rootSessionId)
      this.pump(rootSessionId)
    })()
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
