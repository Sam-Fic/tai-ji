import { check, checkEq, finish, exists, read } from './_assert.mjs'
import {
  MESSAGE_ID_UUID_RE,
  MESSAGE_ID_UUID_SEGMENT,
  appendMessageMarker,
  extractMessageId,
  isMessageId,
  markerLiteral,
  stripMarkers,
} from '../../packages/shared/src/message-identity.ts'

const id = '3dd07cf7-2a51-4bac-9290-01a102af4de9'

checkEq('markerLiteral 单形态', markerLiteral(id), `<!--taiji:msg:${id}-->`)
checkEq('空格分隔追加', appendMessageMarker('原文', id), `原文 <!--taiji:msg:${id}-->`)
check('extractMessageId 新形态', extractMessageId(`原文 <!--taiji:msg:${id}-->`) === id)
check('extractMessageId 旧换行形态', extractMessageId(`原文\n<!--taiji:msg:${id}-->`) === id)
check('extractMessageId legacy u- 形态', extractMessageId(`原文 <!--taiji:msg:u-${id}-->`) === id)
check('extractMessageId 无标记为 null', extractMessageId('普通文本') === null)
check('stripMarkers 空格形态', stripMarkers(`原文 <!--taiji:msg:${id}-->`) === '原文')
check('stripMarkers 旧换行形态', stripMarkers(`原文\n<!--taiji:msg:${id}-->`) === '原文')
check('stripMarkers legacy u- 形态', stripMarkers(`原文 <!--taiji:msg:u-${id}-->`) === '原文')
check('stripMarkers 保留原文尾随空白', stripMarkers('原文 \n') === '原文 \n')
checkEq(
  'stripMarkers 剥中间标记保留后续块',
  stripMarkers(`原文 <!--taiji:msg:${id}-->\n\n<taiji-skill-data>x</taiji-skill-data>`),
  '原文\n\n<taiji-skill-data>x</taiji-skill-data>',
)
check('isMessageId 通过裸 uuid', isMessageId(id) === true)
check('isMessageId 拒绝 legacy u- 形态', isMessageId(`u-${id}`) === false)
check('isMessageId 拒绝大写 hex', isMessageId(id.toUpperCase()) === false)
check('isMessageId 拒绝非 uuid', isMessageId('hello') === false)
checkEq('UUID 正则常量形态', MESSAGE_ID_UUID_SEGMENT, '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')
check('UUID 全串正则锚定', MESSAGE_ID_UUID_RE.test(id) && !MESSAGE_ID_UUID_RE.test(`u-${id}`))

// 静态：shared 收敛到单源 + 旧符号退场
const msg = read('packages/shared/src/message.ts')
check('message.ts 不再定义 persistedPromptTextOf', !msg.includes('persistedPromptTextOf'))
check('message.ts 不再定义 markerLiteral 本体（改由 message-identity 单源）', !msg.includes('export function markerLiteral'))
const idx = read('packages/shared/src/index.ts')
check('shared index 导出新契约', idx.includes('message-identity') || (idx.includes('extractMessageId') && idx.includes('stripMarkers')))
const rr = read('packages/shared/src/revoke-restore.ts')
check('revoke-restore 复用 message-identity 单一剥离', rr.includes('message-identity'))
const reg = read('packages/runtime/src/services/session/session-delivery-registry.ts')
check('registry 不再手写标记字面量', !reg.includes('<!--taiji:msg:'))
check('host-internals msg-id-mapper 已删', !exists('extensions/taiji/host-internals/src/msg-id-mapper.ts'))

finish()
