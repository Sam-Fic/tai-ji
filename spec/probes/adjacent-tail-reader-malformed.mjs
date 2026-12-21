import { check, finish, read } from './_assert.mjs'

const tr = read('packages/runtime/src/services/session/tail-reader.ts')
check('删坏行两拍跳过常量', !tr.includes('MALFORMED_SKIP_STRIKES'))
check('删 malformedStrikes 计数状态', !tr.includes('malformedStrikes'))
check('删两拍跳过上报路径', !tr.includes('updateMalformedStrikes') && !tr.includes('reportSkippedMalformed'))
check('坏行直接跳过并上报（skip 语义保留）', /malformed/i.test(tr))
const cl = read('scripts/check-chat-log-completeness.mjs')
check('check-chat-log-completeness 不再钉坏行两拍常量', !cl.includes('MALFORMED_SKIP_STRIKES'))

finish()
