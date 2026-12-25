import { check, finish, read } from './_assert.mjs'

const constraints = read('docs/constraints.json')
check('constraints C-data-30 重写：不再写 msg-id-mapper', !constraints.includes('msg-id-mapper'))
check('constraints 不再写 user-key-registry', !constraints.includes('user-key-registry'))
const dsr = read('docs/architecture/data-source-registry.md')
check('data-source-registry 删 user-key-registry 登记行', !dsr.includes('user-key-registry.ts'))
check('data-source-registry 删 morph/直标簿记登记', !dsr.includes('morphSegmentsBySession') && !dsr.includes('shownDirectMarkerIds'))
const ps = read('docs/pi-semantics.json')
check('pi-semantics PS-26/109 重写：不再引用 msg-id-mapper', !ps.includes('msg-id-mapper'))
check('pi-semantics 覆盖 transformContext 语义', ps.includes('transformContext'))
check('pi-semantics 覆盖模板展开语义（prompt-templates）', ps.includes('prompt-templates'))
const ctx = read('docs/CONTEXT.md')
check('CONTEXT 投递词条收敛：旧「两阶段回执」词条已退场', !ctx.includes('两阶段回执'))
check('CONTEXT 投递词条收敛：「送达凭据三档」词条已退场', !ctx.includes('送达凭据三档'))
const e2eMap = read('docs/testing/e2e-map.json')
check('e2e-map 不再引用 msg-id-mapper', !e2eMap.includes('msg-id-mapper'))

finish()
