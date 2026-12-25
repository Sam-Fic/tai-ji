import { check, checkEq, finish, exists, read } from './_assert.mjs'
import {
  OUTBOX_FILE_NAME,
  clearDeliveredSlot,
  createEmptyOutboxState,
  markAttempted,
  markDeliveredSlot,
  removePending,
  upsertPending,
} from '../../packages/session-delivery/src/outbox.ts'

const id1 = '11111111-1111-4111-8111-111111111111'
const id2 = '22222222-2222-4222-8222-222222222222'
const mk = (messageId, createdAt, extra = {}) => ({
  messageId,
  content: `content-${messageId}`,
  intent: 'followUp',
  createdAt,
  attempted: false,
  ...extra,
})

const empty = createEmptyOutboxState()
checkEq('空状态形状只有 pending 与 lastDelivered', Object.keys(empty).sort().join(','), 'lastDelivered,pending')
check('空状态 pending 空、槽 null', empty.pending.length === 0 && empty.lastDelivered === null)
checkEq('outbox 文件名', OUTBOX_FILE_NAME, 'outbox.json')

let s = upsertPending(empty, mk(id1, 1))
check('upsert 不改入参', empty.pending.length === 0 && s.pending.length === 1)
const s2 = upsertPending(s, mk(id1, 1, { content: 'updated' }))
check('同 id upsert 幂等替换', s2.pending.length === 1 && s2.pending[0].content === 'updated')
const s3 = upsertPending(s2, mk(id2, 2))
check('不同 id 追加', s3.pending.length === 2 && s3.pending[1].messageId === id2)
const s4 = markAttempted(s3, id1, 'pi busy')
check('markAttempted 置 attempted 并记 lastError', s4.pending[0].attempted === true && s4.pending[0].lastError === 'pi busy')
const s5 = markAttempted(s4, id1)
check('markAttempted 无错误时清 lastError', s5.pending[0].lastError === undefined)
const s6 = markDeliveredSlot(s5, id1)
check('markDeliveredSlot 移入单槽并清 pending', s6.pending.length === 1 && s6.pending[0].messageId === id2 && s6.lastDelivered?.messageId === id1 && s6.lastDelivered?.attempted === true)
const s7 = markDeliveredSlot(s6, id2)
check('单槽随下一次送达替换', s7.lastDelivered?.messageId === id2 && s7.pending.length === 0)
const s8 = clearDeliveredSlot(s7)
check('clearDeliveredSlot 清槽', s8.lastDelivered === null && s8.pending.length === 0)
const s9 = removePending(s5, id2)
check('removePending 删除记录', s9.pending.length === 1 && s9.pending[0].messageId === id1)

const json = JSON.stringify(s3)
check('持久 JSON 无旧行族键', !/"(rev|ok|discard|settled|tombstone|records|terminal)"/.test(json))
const round = JSON.parse(json)
check('JSON round-trip 保形状', round.pending.length === 2 && round.lastDelivered === null)

// 静态：内核旧机制收敛 + runtime 接线
const deliveryTs = read('packages/session-delivery/src/delivery.ts')
check('内核合批已删（无 buildBatchPayload）', !deliveryTs.includes('buildBatchPayload'))
check('corrupt-quarantine 已删', !exists('packages/session-delivery/src/corrupt-quarantine.ts'))
const typesTs = read('packages/session-delivery/src/types.ts')
check('五态枚举退场（无 DeliveryEntryState）', !typesTs.includes('DeliveryEntryState'))
const runtimeSrc = [
  'packages/runtime/src/index.ts',
  'packages/runtime/src/services/session/session-delivery-registry.ts',
  'packages/runtime/src/services/session/outbox-store.ts',
].filter((f) => exists(f)).map((f) => read(f)).join('\n')
check('runtime 接线 outbox.json / OUTBOX_FILE_NAME', runtimeSrc.includes('outbox.json') || runtimeSrc.includes('OUTBOX_FILE_NAME'))

finish()
