/**
 * usage-ledger 探针脚本共用 check 装配（test-growth metrics 重复块消重：同构
 * failures 计数 + check 双行收敛单源）。用法：
 *   import { makeProbeCheck } from './probe-check.mjs'
 *   const { check, failures: failuresCount } = makeProbeCheck()
 *   // ...check(...)...
 *   process.exit(failuresCount() === 0 ? 0 : 1)
 */
export function makeProbeCheck() {
  let failures = 0
  const check = (n, c, d) => { if (!c) { console.log(`FAIL ${n} ${d ?? ''}`); failures++ } else console.log(`ok   ${n}`) }
  return { check, failures: () => failures }
}
