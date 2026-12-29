import { register } from 'tsx/esm/api'
register()

import { register as registerHook } from 'node:module'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { check, checkEq, finish, read, repoRoot } from './_assert.mjs'

const stubUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`

const probeCore = {
  state: null,
  statusQueue: [],
}

const STUBS = {
  vue: stubUrl([
    'export function ref(v) { return { value: v } }',
    'export function watch(source, cb) { if (!source._probeSubs) source._probeSubs = []; source._probeSubs.push(cb); return () => {} }',
    'export function onScopeDispose(cb) { (globalThis.__probeScopeDispose ||= []).push(cb) }',
    'export function computed(fn) { const cell = { get value() { return fn() } }; return cell }',
  ].join('\n')),
  '@taiji/core': stubUrl(
    [
      'const state = { value: "connected", _probeSubs: [] }',
      'export const getState = () => state',
      'export function __probeSetState(s) { const prev = state.value; state.value = s; for (const cb of state._probeSubs) cb(s, prev) }',
      'const api = {',
      '  getStatus: async () => { const next = globalThis.__probeStatusQueue.shift(); if (next === undefined) throw new Error("probe: no queued status"); if (next instanceof Error) throw next; return next },',
      '  check: async () => { const next = globalThis.__probeStatusQueue.shift(); if (next instanceof Error) throw next; return next },',
      '  download: async () => ({ accepted: true, version: "9.9.9" }),',
      '  install: async () => ({ accepted: true, version: "9.9.9" }),',
      '  onProgress: (cb) => { (globalThis.__probeProgressSubs ||= []).push(cb); return () => {} },',
      '  onError: (cb) => { (globalThis.__probeErrorSubs ||= []).push(cb); return () => {} },',
      '  onReceipt: (cb) => { (globalThis.__probeReceiptSubs ||= []).push(cb); return () => {} },',
      '}',
      'export const update = api',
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

const { armUpgradeInFlight, upgradeInFlight, disarmUpgradeInFlight } = await import(
  '../../packages/mobile-renderer/src/shell/upgrade-reconnect.ts'
)
const { createSettingsUpdate } = await import('../../packages/mobile-renderer/src/features/settings-update.ts')
const zhLocale = (await import('../../packages/mobile-renderer/src/locales/zh-CN.ts')).default
const enLocale = (await import('../../packages/mobile-renderer/src/locales/en-US.ts')).default

function flattenKeyPaths(obj, prefix = '') {
  const keys = []
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix === '' ? k : `${prefix}.${k}`
    if (v !== null && typeof v === 'object') keys.push(...flattenKeyPaths(v, p))
    else keys.push(p)
  }
  return keys.sort()
}

function makeSnapshot(phase, extra = {}) {
  const base = {
    currentVersion: '1.2.3',
    latestRelease: null,
    preloadedVersion: null,
    rateLimited: false,
    error: null,
    ...extra,
  }
  if (phase === 'downloading') return { ...base, phase, progress: { percent: extra.percent ?? 0 } }
  if (phase === 'error') return { ...base, phase, error: { message: extra.message ?? 'boom' } }
  return { ...base, phase }
}

function queueStatus(snapshot) {
  globalThis.__probeStatusQueue.push(snapshot)
}

async function drain() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

const UPDATE_TESTIDS = [
  'settings-update',
  'settings-update-version',
  'settings-update-status',
  'settings-update-progress',
  'settings-update-offline',
  'settings-update-error',
  'settings-update-confirm',
  'settings-update-confirm-accept',
  'settings-update-confirm-cancel',
  'settings-update-check',
  'settings-update-download',
  'settings-update-install',
  'settings-update-unsupported',
]

const screenSource = read('packages/mobile-renderer/src/screens/SettingsScreen.vue')
for (const testid of UPDATE_TESTIDS) {
  check(`SettingsScreen 升级段 testid 在场: ${testid}`, screenSource.includes(`data-testid="${testid}"`))
}
check('升级段走 features/settings-update 状态模块', screenSource.includes('features/settings-update'))
check('升级段零 IPC 依赖（SettingsScreen 源码扫描）', !/electronAPI|ipcRenderer|window\.electron/i.test(screenSource))

const settingsUpdatePath = path.join(repoRoot, 'packages/mobile-renderer/src/features/settings-update.ts')
const settingsUpdateSource = readFileSync(settingsUpdatePath, 'utf8')
check('settings-update 消费 core update 域 API', settingsUpdateSource.includes("from '@taiji/core'"))
check('settings-update 零 Electron IPC 依赖（源码扫描）', !/electronAPI|ipcRenderer|electron/i.test(settingsUpdateSource))

const connectionViewSource = read('packages/mobile-renderer/src/shell/connection-view.ts')
check('connection-view failed 抑制消费升级改位', connectionViewSource.includes("s === 'failed' && upgradeInFlight.value"))
check('connection-view failed 抑制落 connecting（重连循环接管不落 failed 终态）', /upgradeInFlight\.value[\s\S]{0,80}shellConnectionState\.value = 'connecting'/.test(connectionViewSource))

const bootstrapSource = read('packages/mobile-renderer/src/bootstrap.ts')
check('bootstrap 装配 setupUpgradeReconnect（retryConnection 注入）', bootstrapSource.includes('setupUpgradeReconnect({ retryConnection })'))

const reconnectSource = read('packages/mobile-renderer/src/shell/upgrade-reconnect.ts')
checkEq('退避起步间隔与 remote-link 同族（1s）', reconnectSource.includes('RECONNECT_BASE_DELAY_MS = 1_000'), true)
checkEq('退避封顶间隔与 remote-link 同族（8s）', reconnectSource.includes('RECONNECT_MAX_DELAY_MS = 8_000'), true)

const zhKeys = flattenKeyPaths(zhLocale).filter((k) => k.startsWith('mobile.settings.update.'))
const enKeys = flattenKeyPaths(enLocale).filter((k) => k.startsWith('mobile.settings.update.'))
checkEq('mobile locales 升级段双侧 key 集合一致', enKeys.join(','), zhKeys.join(','))
check('升级段双侧 key 非空', zhKeys.length >= 15, `zhKeys=${zhKeys.length}`)

const zhUpdateKeys = new Set(zhKeys.map((k) => k.replace('mobile.settings.update.', '')))
for (const required of ['check', 'download', 'install', 'downloading', 'downloaded', 'unsupported', 'connectionLost']) {
  check(`升级段 key 在场: ${required}`, zhUpdateKeys.has(required))
}

globalThis.__probeStatusQueue = []
globalThis.__probeProgressSubs = []
globalThis.__probeErrorSubs = []

let update
update = createSettingsUpdate()

queueStatus(makeSnapshot('downloading', { percent: 40 }))
await update.refreshStatus()
await drain()
checkEq('页面重载形态：挂载拉 status downloading 快照恢复进度态', update.view.value, 'downloading')
checkEq('页面重载形态：进度快照含 percent 且渲染', update.percent.value, 40)

for (const sub of globalThis.__probeProgressSubs) sub({ phase: 'downloading', progress: { percent: 60 } })
await drain()
checkEq('进度广播推进 percent', update.percent.value, 60)

for (const sub of globalThis.__probeProgressSubs) sub({ phase: 'downloading', progress: { percent: 100 } })
await drain()
checkEq('下载终帧 percent 100 自动切点击重启态', update.view.value, 'downloaded')

queueStatus(makeSnapshot('idle', { preloadedVersion: '9.9.9' }))
await update.refreshStatus()
await drain()
checkEq('preloaded 分流：idle 阶段预载包在场直接安装态', update.view.value, 'preloaded')

queueStatus(makeSnapshot('available', { preloadedVersion: '9.8.0', latestRelease: { version: '9.9.9' } }))
await update.refreshStatus()
await drain()
checkEq('preloaded 不抢 available 态（下载入口优先）', update.view.value, 'available')

const freshForUnsupported = createSettingsUpdate()
globalThis.__probeStatusQueue.push(new Error('update orchestrator not wired'))
await freshForUnsupported.refreshStatus()
await drain()
checkEq('不支持态：status 不可达且从未成功过 → unsupported', freshForUnsupported.view.value, 'unsupported')
check('不支持态无动作按钮出口（view 分流后零 check/download/install 入口）', freshForUnsupported.busy.value === false)

queueStatus(makeSnapshot('available', { latestRelease: { version: '9.9.9' } }))
await update.refreshStatus()
await drain()
update.requestConfirm('download')
checkEq('下载确认框受理入口', update.pendingConfirm.value, 'download')
await update.download()
await drain()
checkEq('下载受理后切入进度态（进度随广播推进）', update.view.value, 'downloading')
checkEq('下载受理确认清位', update.pendingConfirm.value, null)

queueStatus(makeSnapshot('downloaded', { preloadedVersion: '9.9.9' }))
await update.refreshStatus()
await drain()
checkEq('下载完成切安装态前置', update.view.value, 'downloaded')
update.requestConfirm('install')
await update.install()
await drain()
checkEq('install 受理后升级改位在场（C-UI-3 重连循环前置态）', upgradeInFlight.value, true)
checkEq('install 受理确认清位', update.pendingConfirm.value, null)

for (const cb of globalThis.__probeScopeDispose ?? []) cb()
await drain()
checkEq('离开设置页（scope dispose 编排跑完）改位不清位——循环继续直到 connected', upgradeInFlight.value, true)
disarmUpgradeInFlight()
checkEq('改位清位出口（显式清位）仍可用', upgradeInFlight.value, false)

queueStatus(makeSnapshot('error', { message: 'download failed' }))
await update.refreshStatus()
await drain()
checkEq('错误快照呈现 error 态与文案', update.view.value, 'error')
check(update.errorMessage.value.includes('download failed'), '错误文案承载快照 message')

queueStatus(makeSnapshot('idle'))
await update.refreshStatus()
await drain()
checkEq('重试检查恢复 idle 态', update.view.value, 'idle')

armUpgradeInFlight()
checkEq('arm 出口置位升级改位', upgradeInFlight.value, true)
disarmUpgradeInFlight()

finish()
process.exit(0)
