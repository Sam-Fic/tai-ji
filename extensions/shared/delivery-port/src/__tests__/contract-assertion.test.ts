import { describe, expect, it, vi } from 'vitest'
import { CompatContractViolation } from '@zhushanwen/extension-protocol/contracts'
import { createDeliveryPort } from '../delivery-port'
import type { DeliveryPortHost } from '../types'

function host(): DeliveryPortHost {
  return {
    appendEntry: vi.fn(), readSessionEntries: () => [], isIdle: () => true, sendMessage: vi.fn(),
    onMessageEnd: () => () => {}, onAgentSettled: () => () => {}, onSessionBeforeCompact: () => () => {},
    onSessionCompact: () => () => {}, onSessionCompactFailed: () => () => {},
    logger: { warn: vi.fn(), debug: vi.fn() },
  }
}

describe('delivery-port producer assertion', () => {
  it('rejects before outbox, dedupe and deliveryId injection', () => {
    const h = host()
    const port = createDeliveryPort(h)
    const envelope = { id: 'same', payload: { kind: 'custom' as const, customType: 'subagent-bg-notify', content: 'x', display: true, details: { id: 'a', status: 'paused', agent: 'x', startedAt: 1 } } }
    expect(() => port.deliver(envelope)).toThrowError(CompatContractViolation)
    expect(h.appendEntry).not.toHaveBeenCalled()
    expect(h.sendMessage).not.toHaveBeenCalled()
    const valid = { ...envelope, payload: { ...envelope.payload, details: { id: 'a', status: 'running', agent: 'x', startedAt: 1 } } }
    port.deliver(valid)
    expect(h.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ details: { ...valid.payload.details, deliveryId: 'same' } }), expect.anything())
    expect(() => port.deliver({ id: 'scheduler', payload: { kind: 'custom', customType: 'pi-scheduler:dispatched', content: 'task', display: true } })).not.toThrow()
  })
})
