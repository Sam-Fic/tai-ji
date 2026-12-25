/**
 * @zhushanwen/session-delivery 测试共享 mock 工厂（消息域收敛版内核面）。
 */
import { expect, vi } from 'vitest'
import type {
  DeliveryIntent,
  DeliveryMessage,
  DeliveryPort,
  DeliveryStore,
  DeliveryStoreRecord,
  SendReceipt,
} from '../src/types.js'

export function makeMockPort(
  overrides?: Partial<DeliveryPort>,
): DeliveryPort & {
  sendCalls: { msg: DeliveryMessage; intent: DeliveryIntent }[]
  idle: boolean
  settleEdges: Array<() => void>
  /** 受理回执脚本：按调用序出队；空队缺省 = 受理成功（void）；Promise = 受理悬挂（测试可控释放）。 */
  receipts: Array<SendReceipt | Error | Promise<void>>
  supportedPayloads: readonly ('text' | 'custom')[]
} {
  const sendCalls: { msg: DeliveryMessage; intent: DeliveryIntent }[] = []
  const settleEdges: Array<() => void> = []
  const receipts: Array<SendReceipt | Error> = []
  let idle = true

  const port = {
    sendCalls,
    settleEdges,
    receipts,
    get idle() { return idle },
    set idle(v: boolean) { idle = v },
    get supportedPayloads() { return overrides?.supportedPayloads ?? (['text', 'custom'] as const) },
    isIdle: () => overrides?.isIdle?.() ?? idle,
    send: vi.fn((msg: DeliveryMessage, intent: DeliveryIntent): SendReceipt | void => {
      sendCalls.push({ msg, intent })
      const scripted = receipts.shift()
      if (scripted instanceof Error) throw scripted
      return scripted
    }),
    subscribeSettled: (cb: () => void) => {
      settleEdges.push(cb)
      return () => {
        const idx = settleEdges.indexOf(cb)
        if (idx !== -1) settleEdges.splice(idx, 1)
      }
    },
    ...(overrides ?? {}),
  }

  return port as typeof port & Partial<DeliveryPort> & { send: DeliveryPort['send'] }
}

export function textMsg(content: string, opts?: Partial<DeliveryMessage>): DeliveryMessage {
  return {
    payload: { kind: 'text', content },
    ...opts,
  }
}

export function customMsg(
  customType: string,
  content: string,
  opts?: Partial<DeliveryMessage>,
): DeliveryMessage {
  return {
    payload: { kind: 'custom', customType, content, display: true },
    ...opts,
  }
}

/** per-message settled 断言：第 index 次终态回调的 msg 为该条原始消息引用。 */
export function expectSettledMsg(
  onSettled: ReturnType<typeof vi.fn>,
  index: number,
  msg: DeliveryMessage,
): void {
  expect(onSettled.mock.calls[index]![0]).toBe(msg)
}

/**
 * DeliveryStore 内存假实现（最小面 + 测试观测）：persist/ack 调用计数与到达序；
 * ack 后记录移入终局集（loadUndelivered 差集、loadAll 全量折叠）。
 */
export class MemoryDeliveryStore implements DeliveryStore {
  readonly records = new Map<string, DeliveryStoreRecord>()
  readonly terminals = new Set<string>()
  readonly calls = { persist: 0, ack: 0, loadUndelivered: 0, loadAll: 0 }
  readonly persistOrder: string[] = []

  persist(record: DeliveryStoreRecord): void {
    this.calls.persist++
    this.persistOrder.push(record.id)
    this.records.set(record.id, record)
  }

  ack(id: string): void {
    this.calls.ack++
    this.terminals.add(id)
  }

  loadUndelivered(): readonly DeliveryStoreRecord[] {
    this.calls.loadUndelivered++
    return [...this.records.values()].filter((r) => !this.terminals.has(r.id))
  }

  loadAll(): { records: readonly DeliveryStoreRecord[] } {
    this.calls.loadAll++
    return { records: [...this.records.values()] }
  }
}
