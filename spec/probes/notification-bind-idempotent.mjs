import { check, finish, read } from './_assert.mjs'

const dp = read('extensions/universal/notify/src/delivery-port/delivery-port.ts')
check('删交接集合 takeInFlightHandoff', !dp.includes('takeInFlightHandoff'))
check('删 predecessorInFlightIds 预占', !dp.includes('predecessorInFlightIds'))
check('bind 幂等复用（稳定代理句柄 / delegate 替换）', dp.includes('bindDeliveryPort') && (dp.includes('delegate') || dp.includes('proxy')))
const nd = read('extensions/universal/session/src/manager/notify-delivery.ts')
check('删单次重提 retryManagedNotifyOnce', !nd.includes('retryManagedNotifyOnce'))
check('recover 差集重放保留', dp.includes('recover') && (dp.includes('delivery-log') || dp.includes('scanDeliveryLog') || dp.includes('deliveryLog')))
const dl = read('extensions/universal/notify/src/delivery-port/delivery-log.ts')
check('通知日志 v1/v2 兼容读保留', dl.includes('v === 1') || dl.includes('v1') || dl.includes('V1'))
check('collected 终局保留（收取唯一性）', dl.includes('collected'))

finish()
