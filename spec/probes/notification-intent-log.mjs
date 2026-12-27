import { check, finish, read } from './_assert.mjs'

const nr = read('extensions/universal/session/src/manager/notify-reconcile.ts')
for (const sym of ['collectDeliveredDeathPairs', 'collectUnregisterReasons', 'buildManagedReconcileBriefing', 'prefilterManagedCandidates']) {
  check(`notify-reconcile 判据链已删：${sym}`, !nr.includes(sym))
}
const dp = read('extensions/universal/notify/src/delivery-port/delivery-port.ts')
check('delivery-port 去通用内核适配（不再 import createDelivery）', !dp.includes('createDelivery'))
check('delivery-port 删 no-op store 适配（无 createKernelAssembly）', !dp.includes('createKernelAssembly'))
check('delivery-port 以日志为单一状态机（delivery-log）', dp.includes('delivery-log') || dp.includes('scanDeliveryLog'))
const reg = read('packages/extension-protocol/src/contracts/pending__register.ts')
check('pending:register 契约扩 deathSeq 持久键', reg.includes('deathSeq'))
const wc = read('extensions/universal/session/src/manager/watch-coordinator.ts')
check('watch-coordinator deathSlots 去进程内存 Set', !/const deathSlots = new Set/.test(wc))
check('watch-coordinator 保留 pending 意图落盘写点', wc.includes('pending:register') || wc.includes('registerPending'))

finish()
