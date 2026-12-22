import { check, finish, read, walk } from './_assert.mjs'

const ud = read('packages/core/src/domain/chat/effects/user-delivery.ts')
for (const sym of [
  'morphSegmentsBySession',
  'captureMorphSegments',
  'shownDirectMarkerIds',
  'degradeUnmatchedKernelDelivery',
  'hasLocalBubbleForMarker',
  'confirmKernelDeliveryOnMessageEnd',
  'logForeignReceiptDecrement',
]) {
  check(`user-delivery 旧机制已删：${sym}`, !ud.includes(sym))
}
check('user-delivery 保留派生投影入口', ud.includes('replaceDeliveryProjection'))
const useChat = read('packages/core/src/domain/chat/useChat.ts')
check('useChat 删 morph 循环与 handled 登记表', !useChat.includes('captureMorphSegments') && !useChat.includes('registerHandledDeliveryTarget') && !useChat.includes('reconcileHandledOrphans'))
const store = read('packages/core/src/domain/chat/store.ts')
check('store 删 inflightCounts 家族', !store.includes('inflightCounts') && !store.includes('incrementInflight'))
check('store 的 appendUser 不再发号', !store.includes('issueMessageClientUuid'))

const meta = read('packages/shared/src/message-metadata.ts')
check('SegmentsMetadataEntry 主键加 messageId', meta.includes('messageId'))
const att = read('packages/runtime/src/services/session/attachment-store.ts')
check('attachment-store 按 messageId 写 sidecar', att.includes('messageId'))
check('attachment-store 旧键 clientUuid 只读兼容保留', att.includes('clientUuid'))
const runtimeSrc = walk('packages/runtime/src').map((f) => read(f)).join('\n')
check('runtime 受理直写 segments（writeSegmentsMetadata 在 runtime 受理链消费）', runtimeSrc.includes('writeSegmentsMetadata'))

finish()
