import type { DeliveryRecord } from '@zhushanwen/extension-protocol'

export type DeliveryRecordEvent =
  | { type: 'dispatched' }
  | { type: 'receipt_delivered'; at: number }
  | { type: 'receipt_rejected'; at: number; reason?: string }
  | { type: 'receipt_cancelled'; at: number; reason?: string }
  | { type: 'load_unconfirmed' }

export function transitionDeliveryRecord(_record: DeliveryRecord, _event: DeliveryRecordEvent): DeliveryRecord {
  throw new Error('not implemented')
}
