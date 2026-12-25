import { check, checkEq, finish, read, exists } from './_assert.mjs'
import {
  createEmptyOutboxState,
  markDeliveredSlot,
  takeStartupPlan,
  upsertPending,
} from '../../packages/session-delivery/src/outbox.ts'

const idA = '11111111-1111-4111-8111-111111111111'
const idB = '22222222-2222-4222-8222-222222222222'
const mk = (messageId, createdAt) => ({
  messageId,
  content: `content-${messageId}`,
  intent: 'followUp',
  createdAt,
  attempted: false,
})

// A: 槽内 id 在 pi entries 命中 → 清槽、不重发
let state = { pending: [], lastDelivered: { ...mk(idA, 1), attempted: true } }
let plan = takeStartupPlan(state, (mid) => (mid === idA ? 'present' : 'absent'))
check('槽命中：清槽', plan.nextState.lastDelivered === null)
checkEq('槽命中：无重发', plan.resend.length, 0)
check('槽命中：verified 含 id', plan.verified.includes(idA))

// B: 槽内 id 缺失 → 同 id 重发（移回 pending，attempted 置真）
state = { pending: [], lastDelivered: { ...mk(idA, 1), attempted: true } }
plan = takeStartupPlan(state, () => 'absent')
check('槽缺失：槽清空', plan.nextState.lastDelivered === null)
check('槽缺失：同 id 重发', plan.resend.length === 1 && plan.resend[0].messageId === idA)
check('槽缺失：记录回到 pending', plan.nextState.pending.some((m) => m.messageId === idA))
check('槽缺失：重发记录 attempted=true', plan.resend[0].attempted === true)

// C: pending 命中删除 / 缺失重发
state = upsertPending(upsertPending(createEmptyOutboxState(), mk(idA, 10)), mk(idB, 20))
plan = takeStartupPlan(state, (mid) => (mid === idA ? 'present' : 'absent'))
check('pending 命中：删除记录', plan.nextState.pending.length === 1 && plan.nextState.pending[0].messageId === idB)
check('pending 缺失：进入重发', plan.resend.length === 1 && plan.resend[0].messageId === idB)
check('pending 命中：verified 含 id', plan.verified.includes(idA))

// D: 无法定论（pi 存活且忙）→ 推迟到事件边沿再查，不重发、不丢记录
state = { pending: [{ ...mk(idA, 10), attempted: true }], lastDelivered: null }
plan = takeStartupPlan(state, () => 'unknown')
check('unknown：不重发', plan.resend.length === 0)
check('unknown：记录留在 pending', plan.nextState.pending.length === 1)
check('unknown：记入 deferred', plan.deferred.includes(idA))

// E: 单槽随下一次 message_end 替换（单槽只护最后一条）
let live = upsertPending(createEmptyOutboxState(), mk(idA, 10))
live = markDeliveredSlot(live, idA)
live = upsertPending(live, mk(idB, 20))
live = markDeliveredSlot(live, idB)
check('单槽随下一次送达替换', live.lastDelivered !== null && live.lastDelivered.messageId === idB && live.pending.length === 0)

// 静态：启动校验接线 + 旧 reattach 包装已删
check('旧 reattach 包装已删', !exists('packages/runtime/src/services/session/reattach-delivery-trigger.ts'))
const idx = read('packages/runtime/src/index.ts')
check('runtime 装配不再用 createReattachRestore', !idx.includes('createReattachRestore'))
const startupWired = ['packages/runtime/src/index.ts', 'packages/runtime/src/services/session/outbox-store.ts', 'packages/runtime/src/services/session/session-delivery-registry.ts']
  .filter((f) => exists(f))
  .some((f) => read(f).includes('takeStartupPlan'))
check('runtime 启动校验消费 takeStartupPlan', startupWired)

finish()
