import { check, finish, read } from './_assert.mjs'

const constraints = read('docs/constraints.json')
check('constraints C-data-30 重写：不再写 msg-id-mapper', !constraints.includes('msg-id-mapper'))
check('constraints 不再写 user-key-registry', !constraints.includes('user-key-registry'))
const dsr = read('docs/architecture/data-source-registry.md')
check('data-source-registry 删 user-key-registry 登记行', !dsr.includes('user-key-registry.ts'))
check('data-source-registry 删 morph/直标簿记登记', !dsr.includes('morphSegmentsBySession') && !dsr.includes('shownDirectMarkerIds'))
const ps = read('docs/pi-semantics.json')
check('pi-semantics PS-26/109 重写：不再引用 msg-id-mapper', !ps.includes('msg-id-mapper'))
check('pi-semantics 覆盖新 pi 语义（transformContext / 模板展开）', ps.includes('transformContext') || ps.includes('prompt-templates'))
const ctx = read('docs/CONTEXT.md')
check('CONTEXT 投递词条收敛（旧两阶段回执/三档凭据词条至少退场一个）', !ctx.includes('两阶段回执') || !ctx.includes('送达凭据三档'))
const e2eMap = read('docs/testing/e2e-map.json')
check('e2e-map 不再引用 msg-id-mapper', !e2eMap.includes('msg-id-mapper'))

finish()
