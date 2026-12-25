import { check, finish, read, walk } from './_assert.mjs'
import {
  appendMessageMarker,
  extractMessageId,
  markerLiteral,
} from '../../packages/shared/src/message-identity.ts'

const id = '33333333-3333-4333-8333-333333333333'

// 模板展开后再加 marker：marker 可被提取；手打 /skill: 空格拼接保留 marker 作为 args
const expanded = '展开后的模板正文（含 args）'
const outbound = appendMessageMarker(expanded, id)
check('模板展开后加 marker 仍可提取', extractMessageId(outbound) === id)
check('手打 /skill: 空格拼接保留 marker 为 args', extractMessageId(`/skill:name ${markerLiteral(id)}`) === id)

// 静态：runtime 有提示模板展开（镜像 pi substitution，从 get_commands sourceInfo.path 取模板）
const runtimeSrc = walk('packages/runtime/src').map((f) => read(f)).join('\n')
check('runtime 含提示模板展开（$ARGUMENTS 镜像）', runtimeSrc.includes('$ARGUMENTS'))
check('runtime 从 get_commands sourceInfo.path 取模板路径', runtimeSrc.includes('sourceInfo.path') || runtimeSrc.includes('sourceInfo?.path'))

const reg = read('packages/runtime/src/services/session/session-delivery-registry.ts')
check('registry 不再用换行拼接 marker', !reg.includes('\\n${markerLiteral') && !reg.includes('\n' + '${markerLiteral'))
check('marker 追加走空格分隔（appendMessageMarker 或空格拼接）', reg.includes('appendMessageMarker') || reg.includes('MESSAGE_MARKER_SEPARATOR') || /`${[^}]*} ${markerLiteral/.test(reg))

finish()
