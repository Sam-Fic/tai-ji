import { check, finish, exists, read } from './_assert.mjs'

const proto = read('packages/shared/src/protocol.ts')
const frame = /interface DeliveryFrameEntry[\s\S]*?\n}/.exec(proto) // oe-exempt:20261220:framework:probe regex literal matches interface name
const reply = /interface DeliverySubmitReply[\s\S]*?\n}/.exec(proto) // oe-exempt:20261220:framework:probe regex literal matches interface name
check('DeliveryFrameEntry 用 messageId 替代 clientUuid', frame !== null && frame[0].includes('messageId') && !frame[0].includes('clientUuid'))
check('DeliverySubmitReply 用 messageId 替代 clientUuid', reply !== null && reply[0].includes('messageId') && !reply[0].includes('clientUuid'))
check('core 客户端发号器已删', !exists('packages/core/src/domain/chat/message-client-uuid.ts'))
const useChat = read('packages/core/src/domain/chat/useChat.ts')
check('useChat 不再发号/写 sidecar/登记 handled 目标', !useChat.includes('issueMessageClientUuid') && !useChat.includes('writeSegments') && !useChat.includes('registerHandledDeliveryTarget'))
check('useChat 消费 runtime 回执 messageId', useChat.includes('messageId'))
const mock = read('packages/core/src/transport/mock/index.ts')
check('mock 传输层自带 messageId（无 runtime 也能回执）', mock.includes('messageId'))
const rows = read('packages/renderer/src/composables/panel/useQueueRows.ts')
check('renderer 队列投影按 messageId', rows.includes('messageId') && !rows.includes('clientUuid'))
const mobile = read('packages/mobile-renderer/src/shell/app-runtime.ts')
check('移动壳按 messageId 接线', mobile.includes('messageId') && !mobile.includes('clientUuid'))

finish()
