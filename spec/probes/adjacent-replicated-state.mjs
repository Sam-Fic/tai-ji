import { check, finish, read } from './_assert.mjs'

const proj = read('packages/runtime/src/services/session/session-state-projection.ts')
check('删 setTimeout(0) 发布补丁', !proj.includes('setTimeout'))
const cfg = read('packages/runtime/src/services/session/replicated-states.config.ts')
check('modelId/thinkingLevel 合并单快照实例（旧双配置至少一个退场）', !(cfg.includes('createModelIdStateConfig') && cfg.includes('createThinkingLevelStateConfig')))
check('单快照配置不再用 300ms 防抖', !/debounceMs:\s*SCALAR_STATE_DEBOUNCE_MS/.test(cfg))
const rs = read('packages/runtime/src/services/session/replicated-state.ts')
check('ReplicatedState 提供 onApplied 同步回调', rs.includes('onApplied'))
check('ReplicatedState 删 300ms 防抖调度（无 setTimeout）', !rs.includes('setTimeout'))
const query = read('packages/runtime/src/services/session/session-state-query.ts')
check('session-state-query 窄视图适配单快照', query.includes('modelId') && (query.includes('scalars') || query.includes('get_state')))

finish()
