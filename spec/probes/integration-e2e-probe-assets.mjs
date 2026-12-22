import { check, finish, read } from './_assert.mjs'

const ps = read('packages/runtime/src/infra/pi/__tests__/pi-semantics-bundle-1.test.ts')
check('PS-26 探针不再读 msg-id-mapper.ts', !ps.includes('msg-id-mapper'))
const c08 = read('scripts/probes/edit-resend/c08-real-pi-identity.mjs')
check('edit-resend 探针不再断言 taiji.client-msg-id 映射', !c08.includes('client-msg-id'))
const scan = read('packages/core/probes/chat-log/static-scan.mjs')
check('core chat-log 静态探针不再扫 msg-id-mapper', !scan.includes('msg-id-mapper'))
const map = read('docs/testing/e2e-map.json')
check('e2e-map 不再引用 host-internals msg-id-mapper 探针', !map.includes('msg-id-mapper'))
const pool = read('test-guard/integration-fs-pool.json')
check('integration-fs-pool 不残留已删测试文件登记', !pool.includes('msg-id-mapper.test.ts'))

finish()
