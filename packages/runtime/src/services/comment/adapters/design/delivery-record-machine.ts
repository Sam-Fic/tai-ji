/**
 * DeliveryRecord.status 显式四态机（Slice A 模型准确化）。
 *
 * 与 CommentThread.state 四态机正交：accepted 为初始态；dispatched 回写只置标记；
 * 回执（delivered/rejected/cancelled）写 at；同态回执幂等返回原记录；终态异态回执
 * 抛 delivery_conflict（文案与错误码与旧手写判定逐字一致）；load_unconfirmed 归
 * rejected(reason=send_unconfirmed) 且不改 at。行为逐键等价旧 adapter 手写判定。
 */
import type { DeliveryRecord } from '@zhushanwen/extension-protocol'

export type DeliveryRecordEvent =
  | { type: 'dispatched' }
  | { type: 'receipt_delivered'; at: number }
  | { type: 'receipt_rejected'; at: number; reason?: string }
  | { type: 'receipt_cancelled'; at: number; reason?: string }
  | { type: 'load_unconfirmed' }

function receiptStatusOf(event: DeliveryRecordEvent): 'delivered' | 'rejected' | 'cancelled' | null {
  if (event.type === 'receipt_delivered') return 'delivered'
  if (event.type === 'receipt_rejected') return 'rejected'
  if (event.type === 'receipt_cancelled') return 'cancelled'
  return null
}

export function transitionDeliveryRecord(record: DeliveryRecord, event: DeliveryRecordEvent): DeliveryRecord {
  if (event.type === 'dispatched') return { ...record, dispatched: true }
  if (event.type === 'load_unconfirmed') {
    return { ...record, status: 'rejected', reason: 'send_unconfirmed' }
  }
  const next = receiptStatusOf(event)
  if (next === null) return record
  if (record.status === next) return record
  if (record.status !== 'accepted') {
    throw Object.assign(new Error(`delivery_conflict: ${record.status} -> ${next}`), { code: 'delivery_conflict' })
  }
  const reason = 'reason' in event ? event.reason : undefined
  return {
    ...record,
    status: next,
    ...(reason !== undefined ? { reason } : {}),
    at: event.at,
  }
}
