import { check, finish, read, walk } from './_assert.mjs'

const nb = read('packages/runtime/src/transport/session-manager-notify-bridge.ts')
check('notify-bridge 尾窗常量下沉共享原语', !nb.includes('TAIL_CHECK_WINDOW_KIB'))
check('notify-bridge 行为契约保留', nb.includes('extractSettleOutcomeFor') && nb.includes('deliverRespondTargets') && nb.includes('settleClaimsOnDeath'))
const er = read('packages/runtime/src/services/session/edit-resend-orchestrator.ts')
check('edit-resend 尾窗常量下沉共享原语', !er.includes('LABEL_ANCHOR_TAIL_WINDOW_BYTES'))
const runtimeFiles = walk('packages/runtime/src')
const sharedPrimitive = runtimeFiles.some((f) => /readLastEntry|readTailEntry|readJsonlTail|readRegularFileTail|readLastJsonlLine|readTailJsonl/.test(read(f)))
check('共享 JSONL 尾读原语在场（runtime 共享实现）', sharedPrimitive)

finish()
