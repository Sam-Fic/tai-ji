import { check, finish, read } from './_assert.mjs'

const reg = read('packages/runtime/src/services/session/session-delivery-registry.ts')
check('压缩瞬态：registry 处理 compaction 边沿', /compaction/i.test(reg))
const rej = read('packages/runtime/src/infra/pi/pi-rejection.ts')
check('Agent is already processing 分类保留在 infra/pi', rej.includes('Agent is already processing') || reg.includes('classifyPromptRejection'))
check('无 200ms 墙钟窗', !reg.includes('RECONCILE_MIN_INTERVAL_MS'))
check('无 holdEdgeTick 宏任务补丁', !reg.includes('holdEdgeTick'))
check('无 setTimeout 时间补丁', !reg.includes('setTimeout'))
check('瞬态重发首败即停（无重试计数/退避常量）', !/RETRY_MAX|BACKOFF|MAX_RETR/i.test(reg))

finish()
