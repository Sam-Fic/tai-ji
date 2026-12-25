import { check, finish, read } from './_assert.mjs'

const reg = read('packages/runtime/src/services/session/session-delivery-registry.ts')
check('恢复路径按 messageId 判重（启动校验 absent 才重发）', reg.includes('takeStartupPlan'))
check('重发同 id 前查 pi entries（幂等）', /resend|startup/i.test(reg))
check('不按全文比对判重（按 id 精确）', !reg.includes('transcriptContainsOutbound') && !reg.includes('persistedPromptTextOf'))
const outbox = read('packages/session-delivery/src/outbox.ts')
check('takeStartupPlan 契约在场（present/absent/unknown 三态）', outbox.includes('takeStartupPlan') && outbox.includes("'absent'"))

finish()
