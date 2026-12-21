import { check, checkEq, finish, read, exists } from './_assert.mjs'
import {
  appendMessageMarker,
  extractMessageId,
  isMessageId,
  markerLiteral,
  stripMarkers,
} from '../../packages/shared/src/message-identity.ts'
import {
  OUTBOX_FILE_NAME,
  createEmptyOutboxState,
  markAttempted,
  markDeliveredSlot,
  takeStartupPlan,
  upsertPending,
} from '../../packages/session-delivery/src/outbox.ts'

const id = '3dd07cf7-2a51-4bac-9290-01a102af4de9'

// 1) 受理：messageId 由 runtime 生成，写 outbox pending
let state = createEmptyOutboxState()
state = upsertPending(state, {
  messageId: id,
  content: 'hello',
  segments: [{ type: 'text', text: 'hello' }],
  intent: 'followUp',
  createdAt: 1000,
  attempted: false,
})
const onDisk = JSON.parse(JSON.stringify(state))
check('submit 后 outbox 有 pending 记录', onDisk.pending.length === 1 && onDisk.pending[0].messageId === id)
checkEq('outbox 文件名契约', OUTBOX_FILE_NAME, 'outbox.json')

// 2) 出站：交给 pi（attempted=true），文本尾空格分隔追加单形态 marker
state = markAttempted(state, id)
const outbound = appendMessageMarker('hello', id)
check('出站文本带单形态 marker', outbound === `hello ${markerLiteral(id)}`)
check('messageId 形态合法', isMessageId(id))

// 3) 落盘：pi user entry 文本含 marker，可提取且显示剥离干净
checkEq('从落盘文本提取 messageId', extractMessageId(outbound), id)
checkEq('显示剥离不残留标记', stripMarkers(outbound), 'hello')

// 4) message_end(user) 即 delivered：pending 清空、单槽记录该条
state = markDeliveredSlot(state, id)
checkEq('delivered 后 pending 清空', state.pending.length, 0)
check('delivered 后单槽为最后一条', state.lastDelivered !== null && state.lastDelivered.messageId === id)

// 5) 重开恢复：槽内 id 已在 pi entries → 清槽、不重发
const plan = takeStartupPlan(state, (mid) => (mid === id ? 'present' : 'absent'))
check('启动校验：槽命中则清槽', plan.nextState.lastDelivered === null)
check('启动校验：不重发', plan.resend.length === 0)
check('启动校验：verified 含该 id', plan.verified.includes(id))

// 6) 真实源码接线：outbox 契约从 session-delivery 导出，runtime 消费
const sdIndex = read('packages/session-delivery/src/index.ts')
check('session-delivery 导出 outbox 契约', sdIndex.includes('outbox'))
const runtimeFiles = [
  'packages/runtime/src/services/session/outbox-store.ts',
  'packages/runtime/src/services/session/session-delivery-registry.ts',
  'packages/runtime/src/index.ts',
]
const runtimeJoined = runtimeFiles.filter((f) => exists(f)).map((f) => read(f)).join('\n')
check('runtime 接线 outbox 存储/启动校验', runtimeJoined.includes('outbox.json') || runtimeJoined.includes('OUTBOX_FILE_NAME') || runtimeJoined.includes('takeStartupPlan') || runtimeJoined.includes('createEmptyOutboxState'))

// 7) 旧机制已删（message_end 即 delivered 链收敛）
const reg = read('packages/runtime/src/services/session/session-delivery-registry.ts')
for (const legacy of ['RECONCILE_MIN_INTERVAL_MS', 'splitComposed', 'transcriptContainsOutbound', 'persistedPromptTextOf', 'piQueueTexts', 'holdEdgeTick']) {
  check(`registry 旧机制已删：${legacy}`, !reg.includes(legacy))
}

finish()
