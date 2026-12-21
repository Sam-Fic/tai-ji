import { check, finish, read, exists } from './_assert.mjs'

const reg = read('packages/runtime/src/services/session/session-delivery-registry.ts')
for (const sym of ['isUnmarkedEntry', 'matchUnmarkedEntryId', 'refreshCommandList', 'settleAcceptedEntry', 'notifyDeliveryHandled', 'unmarkedEntryIds']) {
  check(`registry 命令旧通路已删：${sym}`, !reg.includes(sym))
}
check('user-key-registry 已删', !exists('packages/runtime/src/services/session/user-key-registry.ts'))
const disp = read('packages/runtime/src/services/session/message-dispatcher.ts')
check('dispatcher 不再依赖 userKeyRegistry', !disp.includes('userKeyRegistry'))
check('dispatcher 仍做命令/技能名判定（getCommands）', disp.includes('getCommands'))
const handler = read('packages/runtime/src/transport/session-message-handler.ts')
check('delivery.submit 校验改 messageId 形态（isMessageId）', handler.includes('isMessageId'))
check('wire 校验不再用 isMessageClientUuid', !handler.includes('isMessageClientUuid'))
check('submit 回执字段用 messageId', handler.includes('messageId'))

finish()
