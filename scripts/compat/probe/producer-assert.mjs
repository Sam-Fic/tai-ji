// producer-assert 断言探针（C-ext-33 machine enforcement，ADR-0203 产出断言面自检）：
// 验证 extension-protocol 契约断言面的真实行为——
//   ① assertDetails 对已登记契约合法载荷放行、非法载荷抛 COMPAT_PRODUCER_SCHEMA_VIOLATION；
//   ② contracts 子出口（packages/extension-protocol/src/contracts-entry.ts）的 assertDetails re-export 与
//     contracts 侧同一实现（单一入口契约的编译/运行双面一致）——主 barrel 不再
//     re-export contracts（冷载成本隔离，子出口是唯一公共入口面）；
//   ③ assertContractPayload 对未登记 customType 抛 COMPAT_NO_SCHEMA。
// 契约源是 .ts（相对 import 无扩展名），裸 node ESM 拒解析（ERR_MODULE_NOT_FOUND）
// ——经 tsx/esm/api tsImport 加载（与 contracts-index-sync.mjs 同通路）。
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tsImport } from 'tsx/esm/api'

const root = resolve(process.argv[2] ?? '.')
const contractDir = join(root, 'packages/extension-protocol/src/contracts')
const { CONTRACTS } = await tsImport(pathToFileURL(join(contractDir, 'index.ts')).href, import.meta.url)
const contractsAssert = await tsImport(pathToFileURL(join(contractDir, 'assert.ts')).href, import.meta.url)
const contractsEntry = await tsImport(pathToFileURL(join(root, 'packages/extension-protocol/src/contracts-entry.ts')).href, import.meta.url)
const { assertContractPayload, assertDetails, CompatContractViolation } = contractsAssert
const rootAssert = contractsEntry.assertDetails
const valid = { id:'a', status:'running', agent:'x', startedAt:1 }
assert.equal(assertDetails(CONTRACTS['subagent-bg-notify'].producerSchema, 'subagent-bg-notify', valid), valid)
assert.equal(rootAssert(CONTRACTS['subagent-bg-notify'].producerSchema, 'subagent-bg-notify', valid), valid)
assert.throws(() => assertDetails(CONTRACTS['subagent-bg-notify'].producerSchema, 'subagent-bg-notify', { ...valid, status:'paused' }), (error) => error instanceof CompatContractViolation && error.code === 'COMPAT_PRODUCER_SCHEMA_VIOLATION' && error.errors.some((entry) => entry.path === '/status'))
assert.throws(() => assertContractPayload({ customType:'not-registered', details:{} }), (error) => error.code === 'COMPAT_NO_SCHEMA')
console.log('accepted=1')
console.log('COMPAT_PRODUCER_SCHEMA_VIOLATION')
console.log('path=/status')
console.log('COMPAT_NO_SCHEMA')
