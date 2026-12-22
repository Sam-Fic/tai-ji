import { check, finish, exists, read } from './_assert.mjs'

check('reattach 包装已删', !exists('packages/runtime/src/services/session/reattach-delivery-trigger.ts'))
const leaf = read('packages/runtime/src/services/session/session-leaf-verify.ts')
check('leaf-verify 删 8 跳回溯', !leaf.includes('LEAF_RETRY_MAX_HOPS') && !leaf.includes('leafRetryCandidates'))
const er = read('packages/runtime/src/services/session/edit-resend-orchestrator.ts')
check('edit-resend 删盘面尾读验证', !er.includes('verifyLabelAnchorPersisted') && !er.includes('LABEL_ANCHOR_TAIL_WINDOW_BYTES'))
check('edit-resend 不再 import node:fs', !er.includes('node:fs'))
const rev = read('packages/runtime/src/services/session/revoke-orchestrator.ts')
check('revoke-orchestrator 保留撤回编排', /revoke/i.test(rev))
const reg = read('packages/runtime/src/services/session/session-delivery-registry.ts')
check('registry 删撤销内存意图集', !reg.includes('pendingRevoke') && !reg.includes('redeemedRevokes'))
check('registry 删全文定位 locateEntryByContent', !reg.includes('locateEntryByContent'))

finish()
