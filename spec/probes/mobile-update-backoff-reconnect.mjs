import { register } from 'tsx/esm/api'
register()

import { register as registerHook } from 'node:module'
import { check, checkEq, finish, read } from './_assert.mjs'

const stubUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`

const STUBS = {
  vue: stubUrl(
    [
      'export function ref(v) { return { value: v } }',
      'export function watch(source, cb) { if (!source._probeSubs) source._probeSubs = []; source._probeSubs.push(cb); return () => {} }',
    ].join('\n'),
  ),
  '@taiji/core': stubUrl(
    [
      'const state = { value: "connected", _probeSubs: [] }',
      'export const getState = () => state',
      'export function __probeSetState(s) { const prev = state.value; state.value = s; for (const cb of state._probeSubs) cb(s, prev) }',
    ].join('\n'),
  ),
}

const hookSource = `
const STUBS = ${JSON.stringify(STUBS)}
export async function resolve(specifier, context, nextResolve) {
  if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
    return { url: STUBS[specifier], format: 'module', shortCircuit: true }
  }
  return nextResolve(specifier, context)
}
`
registerHook(`data:text/javascript;base64,${Buffer.from(hookSource).toString('base64')}`, import.meta.url)

const scheduled = []
const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = (fn, ms) => {
  scheduled.push({ fn, ms })
  return realSetTimeout(() => {}, 1_000_000)
}

async function drain() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

async function tick() {
  const next = scheduled.shift()
  if (next === undefined) return null
  next.fn()
  await drain()
  return next.ms
}

const core = await import('@taiji/core')
const { armUpgradeInFlight, disarmUpgradeInFlight, upgradeInFlight, reconnectAttempts, resetUpgradeReconnectForTest, setupUpgradeReconnect } = await import(
  '../../packages/mobile-renderer/src/shell/upgrade-reconnect.ts'
)

const retryLog = []
const retryConnection = async () => {
  retryLog.push(retryLog.length)
  if (retryLog.length === 2) throw new Error('orchestration failed once')
}

setupUpgradeReconnect({ retryConnection })

async function drive(msSequence) {
  const got = []
  for (let i = 0; i < msSequence.length; i += 1) {
    const ms = await tick()
    if (ms === null) break
    got.push(ms)
  }
  return got
}

armUpgradeInFlight()
checkEq('arm 后改位在场', upgradeInFlight.value, true)
core.__probeSetState('disconnected')
await drain()
check('任意断连形态（disconnected 非 close 1001）进循环', scheduled.length > 0, `scheduled=${scheduled.length}`)

const got = await drive([1000, 2000, 4000, 8000, 8000])
checkEq('退避序列 1s→2s→4s→8s 封顶持续', got.join(','), '1000,2000,4000,8000,8000')
checkEq('重连尝试次数与拍数一致', reconnectAttempts.value, 5)
checkEq('retryConnection 抛错不中止循环（抛错发生在第 2 拍，循环仍跑满 5 拍）', reconnectAttempts.value > 2, true)

core.__probeSetState('connected')
await drain()
checkEq('connected 到达清位', upgradeInFlight.value, false)
await tick()
check('connected 后循环停止（消耗挂起拍后无新调度）', scheduled.length === 0, `scheduled=${scheduled.length}`)
const afterStop = await drive([8000, 8000])
checkEq('清位后不再发起尝试', afterStop.length, 0)

core.__probeSetState('disconnected')
await drain()
check('改位不在场断线不进循环', scheduled.length === 0, `scheduled=${scheduled.length}`)

core.__probeSetState('connected')
await drain()
armUpgradeInFlight()
core.__probeSetState('disconnected')
await drain()
check('重新 arm 后新断线沿再次进循环', scheduled.length > 0)
const oneBeat = await tick()
checkEq('重进循环从 1s 起步', oneBeat, 1000)
disarmUpgradeInFlight()
await drain()
await tick()
check('改位清位（disarm）后循环停止', scheduled.length === 0, `scheduled=${scheduled.length}`)
const afterDisarm = await drive([8000])
checkEq('清位后不再发起尝试', afterDisarm.length, 0)

checkEq(
  'settings-update 卸载编排零 disarm（离开设置页不清位，循环继续直到 connected）',
  /disarmUpgradeInFlight/.test(read('packages/mobile-renderer/src/features/settings-update.ts')),
  false,
)
checkEq(
  '升级改位 arm 出口唯一在 install 受理点（settings-update install 编排）',
  /armUpgradeInFlight\(\)/.test(read('packages/mobile-renderer/src/features/settings-update.ts')),
  true,
)

globalThis.setTimeout = realSetTimeout

const reconnectSource = read('packages/mobile-renderer/src/shell/upgrade-reconnect.ts')
const remoteLinkSource = read('apps/electron/main/remote-link/controller.ts')
checkEq(
  '退避起步常量与 remote-link RECONNECT_BASE_DELAY_MS 同族同值',
  /RECONNECT_BASE_DELAY_MS = 1_000/.test(reconnectSource) && /RECONNECT_BASE_DELAY_MS = 1_000/.test(remoteLinkSource),
  true,
)
checkEq(
  '退避封顶常量与 remote-link RECONNECT_MAX_DELAY_MS 同族同值',
  /RECONNECT_MAX_DELAY_MS = 8_000/.test(reconnectSource) && /RECONNECT_MAX_DELAY_MS = 8_000/.test(remoteLinkSource),
  true,
)
checkEq('循环无超时上限（无超时判死词表：timeout/deadline/maxAttempts/giveUp/maxRetries）', /\btimeout\b|deadline|maxAttempts|giveUp|maxRetries/i.test(reconnectSource), false)
checkEq('循环无时间预算比较分支（无 elapsed/performance.now 判逝）', /elapsed|performance\.now|Date\.now/i.test(reconnectSource), false)
checkEq('循环唯一退出条件 = 改位清位或 connected 到达（无失败计数放弃分支）', /while \(upgradeInFlight\.value\)/.test(reconnectSource), true)

const connectionViewSource = read('packages/mobile-renderer/src/shell/connection-view.ts')
checkEq('升级改位在场 failed 抑制（断线不落 failed 终态，重连循环接管）', /s === 'failed' && upgradeInFlight\.value/.test(connectionViewSource), true)
checkEq('onGoingAway restarting 文案态在场（断线条 restarting 优先承接升级重启窗口）', /runtimeRestarting\.value \? 'mobile\.restarting' : 'mobile\.reconnecting'/.test(connectionViewSource), true)
checkEq('重启窗口复位点 = connected 到达（与清位同沿）', /runtimeRestarting\.value = false/.test(connectionViewSource), true)

const bootstrapSource = read('packages/mobile-renderer/src/bootstrap.ts')
checkEq('bootstrap 装配升级重连循环（既有 retryConnection 注入）', bootstrapSource.includes('setupUpgradeReconnect({ retryConnection })'), true)

finish()
process.exit(0)
