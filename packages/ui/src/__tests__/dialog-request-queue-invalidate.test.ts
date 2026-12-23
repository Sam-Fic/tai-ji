/**
 * dialog 通道失效摘除（dmg-r1-5）：普通 dialog 队列接 requests-invalidated 终结广播。
 *
 * 契约：
 * - queue.invalidate(sessionId, requestIds) 按 requestId 精确摘除本分区条目（队首重算 +
 *   pendingCountBySession 计数同步）；分区不存在 / 未知 requestId 均 no-op（不建空分区）。
 * - source.onInvalidate 可选订阅由队列工厂接入（双壳共享 source 工厂实现它 →
 *   queue 内的 dialog 随另一侧壳应答 / 非 respond 终结同步收起）。
 */
import { describe, it, expect, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { InternalEventBus } from '@taiji/core/extension-host'
import {
  createDialogRequestQueue,
  type DialogRequest,
  type DialogRequestQueue,
  type DialogRequestSource,
  type UiResponseTransport,
} from '../extension-host/dialog-request-queue'
import { createCompanionDialogAdapters } from '../extension-host/shell-adapters'

function makeRequest(overrides: Partial<DialogRequest> & { requestId: string; sessionId: string }): DialogRequest {
  return { source: 'pi', method: 'confirm', receivedAt: Date.now(), ...overrides }
}

function createHarness() {
  const handlers: {
    request: ((req: DialogRequest) => void) | null
    invalidate: ((sid: string, ids: readonly string[]) => void) | null
  } = { request: null, invalidate: null }
  const source: DialogRequestSource = {
    onUiRequest(handler) {
      handlers.request = handler
      return () => {}
    },
    onInvalidate(handler) {
      handlers.invalidate = handler
      return () => {}
    },
  }
  const transport: UiResponseTransport = {
    sendPiResponse: vi.fn((): boolean => true),
    sendPluginResponse: vi.fn((): boolean => true),
  }
  const sid = ref<string | null>('A')
  const scope = effectScope()
  let queue!: DialogRequestQueue
  scope.run(() => {
    queue = createDialogRequestQueue(transport, sid, source)
  })
  return { queue, handlers, sid, scope }
}

describe('DialogRequestQueue.invalidate（失效摘除）', () => {
  it('按 requestId 精确摘除：队首切到剩余条目 + 计数同步 + 移除全部则分区清空', () => {
    const { queue, handlers, scope } = createHarness()
    try {
      handlers.request?.(makeRequest({ requestId: 'r1', sessionId: 'A' }))
      handlers.request?.(makeRequest({ requestId: 'r2', sessionId: 'A' }))
      expect(queue.currentRequest.value?.requestId).toBe('r1')
      expect(queue.pendingCountBySession.value.get('A')).toBe(2)

      queue.invalidate('A', ['r1'])
      expect(queue.currentRequest.value?.requestId).toBe('r2')
      expect(queue.pendingCount.value).toBe(1)
      expect(queue.pendingCountBySession.value.get('A')).toBe(1)

      // 幂等 / 未知 id：不抛不抖计数
      queue.invalidate('A', ['nope'])
      expect(queue.pendingCount.value).toBe(1)
    } finally {
      scope.stop()
    }
  })

  it('分区不存在：no-op 且不建空分区（计数登记表不出现该 sid）', () => {
    const { queue, scope } = createHarness()
    try {
      queue.invalidate('B', ['r1'])
      expect(queue.pendingCountBySession.value.size).toBe(0)
    } finally {
      scope.stop()
    }
  })

  it('source.onInvalidate 订阅入队工厂：终结广播直达队列（双壳同一通路）', () => {
    const { queue, handlers, scope } = createHarness()
    try {
      handlers.request?.(makeRequest({ requestId: 'r1', sessionId: 'A' }))
      expect(queue.pendingCount.value).toBe(1)
      handlers.invalidate?.('A', ['r1'])
      expect(queue.currentRequest.value).toBeUndefined()
      expect(queue.pendingCount.value).toBe(0)
    } finally {
      scope.stop()
    }
  })

  it('共享 source（shell-adapters）实现 onInvalidate：bus requests-invalidated → 队列摘除', () => {
    const bus = new InternalEventBus()
    const adapters = createCompanionDialogAdapters(bus)
    const seen: Array<[string, readonly string[]]> = []
    const off = adapters.source.onInvalidate?.((sid, ids) => seen.push([sid, ids]))
    bus.emit({ kind: 'requests-invalidated', sessionId: 'A', requestIds: ['r1'], reason: 'responded' })
    expect(seen).toEqual([['A', ['r1']]])
    off?.()
    bus.emit({ kind: 'requests-invalidated', sessionId: 'A', requestIds: ['r2'], reason: 'turn-aborted' })
    expect(seen).toHaveLength(1)
  })
})
