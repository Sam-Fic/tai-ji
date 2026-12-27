import type { DeliveryEntry, DeliveryStoreRecord } from './types.js'
import type { OutboxMessage } from './outbox.js'

export type DeliveryProjectionState = 'queued' | 'delivering' | 'delivered' | 'failed'

export interface DeliveryFacts { // oe-exempt:20261227:framework:delivery projection facts contract
  present: boolean
  delivered: boolean
  attempted: boolean
  lastError?: string
}

export function initialDeliveryFacts(): DeliveryFacts {
  throw new Error('not implemented')
}

export function projectDeliveryState(_facts: DeliveryFacts): DeliveryProjectionState {
  throw new Error('not implemented')
}

export function attemptedFacts(_facts: DeliveryFacts, _lastError?: string): DeliveryFacts {
  throw new Error('not implemented')
}

export function failedFacts(_facts: DeliveryFacts, _lastError: string): DeliveryFacts {
  throw new Error('not implemented')
}

export function deferralFacts(_facts: DeliveryFacts): DeliveryFacts {
  throw new Error('not implemented')
}

export function retryAcceptedFacts(_facts: DeliveryFacts): DeliveryFacts {
  throw new Error('not implemented')
}

export function resendFacts(_facts: DeliveryFacts): DeliveryFacts {
  throw new Error('not implemented')
}

export function deliveredFacts(_facts: DeliveryFacts): DeliveryFacts {
  throw new Error('not implemented')
}

export function factsFromDeliveryEntry(_entry: DeliveryEntry): DeliveryFacts {
  throw new Error('not implemented')
}

export function factsFromOutboxMessage(_msg: OutboxMessage): DeliveryFacts {
  throw new Error('not implemented')
}

export function factsFromDeliveryRecord(
  _record: DeliveryStoreRecord,
  _env: { terminal: boolean; attempted?: boolean; lastError?: string },
): DeliveryFacts {
  throw new Error('not implemented')
}
