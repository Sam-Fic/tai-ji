import { register } from 'tsx/esm/api'
register()

import { register as registerHook } from 'node:module'
import { check, checkEq, finish, walk } from './_assert.mjs'

const stubUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`

const STUBS = {
  '@/i18n': stubUrl("export const getLocale = () => 'zh-CN'; export default { global: { t: (key) => key } }"),
  '@/composables/useToast': stubUrl(
    'export const useToast = () => ({ info: () => {}, warning: () => {}, error: () => {}, success: () => {} })',
  ),
  '@/lib/ipc': stubUrl('export const openExternal = async () => {}'),
  '@/api/domains/settings': stubUrl(
    'export const checkForUpdate = async () => ({ info: null, rateLimited: false });' +
      'export const updateDownload = async () => ({ downloaded: true });' +
      'export const updateInstall = async () => ({ triggerRestart: true });' +
      'export const getPreloaded = async () => null;' +
      'export const getPendingUpdate = async () => null;' +
      'export const getLaunchResult = async () => null;' +
      'export const getUpdateSettings = async () => ({ preDownload: false, autoUpdate: true });' +
      'export const onUpdateProgress = () => () => {};' +
      'export const onUpdateError = () => () => {}',
  ),
  '@/stores/remote-link': stubUrl("export const useRemoteLinkStore = () => ({ status: { phase: 'idle' } })"),
  pinia: stubUrl('export const getActivePinia = () => undefined'),
  '@taiji/core': stubUrl('export const toErrorMessage = (e) => (e instanceof Error ? e.message : String(e))'),
  '@taiji/ui/features/chat/markdown': stubUrl('export const renderMarkdown = async () => "<p>x</p>"'),
  '@taiji/core/transport/api/domains/update': stubUrl(
    'const boom = () => { throw new Error("probe stub: core api must not be called without injection") };' +
      'export const getStatus = boom; export const check = boom; export const download = boom;' +
      'export const install = boom; export const onProgress = boom; export const onError = boom;' +
      'export const onReceipt = boom',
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

const { Window } = await import('happy-dom')
const domWindow = new Window()
globalThis.window = domWindow
globalThis.document = domWindow.document
let domHidden = false
Object.defineProperty(domWindow.document, 'hidden', { get: () => domHidden, configurable: true })
Object.defineProperty(domWindow.document, 'visibilityState', { get: () => (domHidden ? 'hidden' : 'visible'), configurable: true })
globalThis.__APP_VERSION__ = '0.0.0'

const { effectScope } = await import('vue')
const { createAppUpdateController } = await import(
  '../../packages/renderer/src/composables/features/settings/useAppUpdate.ts'
)
const { REMOTE_NOT_READY_ERROR } = await import(
  '../../packages/renderer/src/composables/features/settings/use-app-update-ws.ts'
)

function makeRelease(version) {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: `notes ${version}`,
    publishedAt: '2026-07-01T00:00:00Z',
    htmlUrl: 'https://example.com/release',
    assets: {},
  }
}

function baseSnapshot(phase, extra) {
  return { phase, currentVersion: '1.0.0', latestRelease: null, preloadedVersion: null, rateLimited: false, error: null, ...extra }
}

function makeIpc() {
  const calls = {
    checkForUpdate: [],
    updateDownload: [],
    updateInstall: [],
    getPreloaded: 0,
    getPendingUpdate: 0,
    getLaunchResult: 0,
    getUpdateSettings: 0,
    openExternal: 0,
  }
  let progressCb = null
  let errorCb = null
  return {
    calls,
    async checkForUpdate(opts) {
      calls.checkForUpdate.push(opts)
      return { info: null, rateLimited: false }
    },
    async updateDownload(version) {
      calls.updateDownload.push(version)
      return { downloaded: true }
    },
    async updateInstall() {
      calls.updateInstall.push(1)
      return { triggerRestart: true }
    },
    async getPreloaded() {
      calls.getPreloaded++
      return null
    },
    async getPendingUpdate() {
      calls.getPendingUpdate++
      return null
    },
    async getLaunchResult() {
      calls.getLaunchResult++
      return null
    },
    async getUpdateSettings() {
      calls.getUpdateSettings++
      return { preDownload: false, autoUpdate: true }
    },
    async openExternal() {
      calls.openExternal++
    },
    onUpdateProgress(cb) {
      progressCb = cb
      return () => {
        progressCb = null
      }
    },
    onUpdateError(cb) {
      errorCb = cb
      return () => {
        errorCb = null
      }
    },
    fireProgress(p) {
      progressCb?.(p)
    },
    fireError(e) {
      errorCb?.(e)
    },
  }
}

function makeWs(snapshot) {
  const calls = { getStatus: 0, check: 0, checkForces: [], download: 0, install: 0 }
  let next = snapshot
  let progressCb = null
  let errorCb = null
  let receiptCb = null
  return {
    calls,
    setSnapshot(s) {
      next = s
    },
    async getStatus() {
      calls.getStatus++
      return next
    },
    async check(force) {
      calls.check++
      calls.checkForces.push(force)
      return next
    },
    async download() {
      calls.download++
      return { accepted: true, version: '0.9.0' }
    },
    async install() {
      calls.install++
      return { accepted: true, version: '0.9.0' }
    },
    onProgress(cb) {
      progressCb = cb
      return () => {
        progressCb = null
      }
    },
    onError(cb) {
      errorCb = cb
      return () => {
        errorCb = null
      }
    },
    onReceipt(cb) {
      receiptCb = cb
      return () => {
        receiptCb = null
      }
    },
    fireProgress(frame) {
      progressCb?.(frame)
    },
    fireError(s) {
      errorCb?.(s)
    },
    fireReceipt(receipt) {
      receiptCb?.(receipt)
    },
  }
}

function mountRouteScenario(routeState, snapshot) {
  const ipc = makeIpc()
  const ws = makeWs(snapshot)
  const controller = createAppUpdateController({ ipc, ws, route: () => routeState })
  return { ipc, ws, controller }
}

const available = baseSnapshot('available', { latestRelease: makeRelease('0.9.0') })

{
  const { ipc, ws, controller } = mountRouteScenario({ remoteActive: false, upstreamReady: true }, available)
  const scope = effectScope()
  scope.run(() => {
    controller.subscribeProgress()
  })
  await controller.checkForUpdate(true, 'manual')
  check('local 态 check 走 WS update 域', ws.calls.check === 1)
  checkEq('local 态 check force 透传 WS 通道（手动检查跳缓存）', JSON.stringify(ws.calls.checkForces), JSON.stringify([true]))
  check('local 态 check 不打本机 IPC 面', ipc.calls.checkForUpdate.length === 0)
  check('local 态 check 后 9 态状态机接 WS 快照', controller.state.state === 'available')
  controller.state.latestRelease = makeRelease('0.9.0')
  await controller.performDownload()
  check('local 态 download 走 WS update 域', ws.calls.download === 1)
  check('local 态 download 不打本机 IPC 面', ipc.calls.updateDownload.length === 0)
  await controller.performInstall()
  check('local 态 install 走 WS update 域', ws.calls.install === 1)
  check('local 态 install 不打本机 IPC 面', ipc.calls.updateInstall.length === 0)
  check('local 态 install 受理后保持 replacing（终态收敛归 onReceipt，无过早 restarting）', controller.state.state === 'replacing')
  ws.fireReceipt({ accepted: true, version: '0.9.0' })
  check('local 态 install 终态回执（piOnly 缺省）收敛 restarting', controller.state.state === 'restarting')
  scope.stop()
}

{
  const { ipc, ws, controller } = mountRouteScenario({ remoteActive: true, upstreamReady: true }, available)
  controller.state.latestRelease = makeRelease('0.9.0')
  controller.state.state = 'available'
  await controller.checkForUpdate(true, 'manual')
  await controller.performDownload()
  await controller.performInstall()
  check('remote 就绪：服务端升级走 WS update 域', ws.calls.check === 1 && ws.calls.download === 1 && ws.calls.install === 1)
  check('remote 就绪：服务端升级不打本机 IPC 面', ipc.calls.checkForUpdate.length === 0 && ipc.calls.updateDownload.length === 0 && ipc.calls.updateInstall.length === 0)

  const clientResult = await controller.checkClientForUpdate(true)
  checkEq('remote 就绪：手动检查 force 透传 WS 通道', JSON.stringify(ws.calls.checkForces), JSON.stringify([true]))
  check('remote 态：客户端检查走本机 update:* IPC 面', ipc.calls.checkForUpdate.length === 1)
  check('remote 态：客户端检查入参照旧（force 透传）', JSON.stringify(ipc.calls.checkForUpdate[0]) === JSON.stringify({ force: true }))
  check('remote 态：客户端检查返回 IPC 原始结果', clientResult.info === null && clientResult.rateLimited === false)
  const dl = await controller.performClientDownload('0.9.0')
  check('remote 态：客户端下载走本机 update:* IPC 面', ipc.calls.updateDownload.length === 1 && dl.downloaded === true)
  check('remote 态：客户端下载入参照旧（version 意图）', ipc.calls.updateDownload[0] === '0.9.0')
  await controller.performClientInstall()
  check('remote 态：客户端安装走本机 update:* IPC 面', ipc.calls.updateInstall.length === 1)
  check('remote 态：客户端升级不打 WS 域（双向不串线）', ws.calls.check === 1 && ws.calls.download === 1 && ws.calls.install === 1)
}

{
  const { ipc, ws, controller } = mountRouteScenario({ remoteActive: true, upstreamReady: false }, available)
  await controller.checkForUpdate(true, 'manual')
  check('未就绪：check 拒绝且不回落本机（fail-visible error 态）', controller.state.state === 'error')
  check('未就绪：check 不打 WS 域', ws.calls.check === 0)
  check('未就绪：check 不回落本机 IPC 面', ipc.calls.checkForUpdate.length === 0)

  controller.state.state = 'available'
  controller.state.errorMessage = ''
  controller.state.latestRelease = makeRelease('0.9.0')
  await controller.performDownload()
  check('未就绪：download 拒绝且报错显式', controller.state.state === 'error' && controller.state.errorMessage === REMOTE_NOT_READY_ERROR)
  check('未就绪：download 不打 WS 域', ws.calls.download === 0)
  check('未就绪：download 不回落本机 IPC 面', ipc.calls.updateDownload.length === 0)

  controller.state.state = 'available'
  controller.state.errorMessage = ''
  await controller.performInstall()
  check('未就绪：install 拒绝且报错显式', controller.state.state === 'error' && controller.state.errorMessage === REMOTE_NOT_READY_ERROR)
  check('未就绪：install 不打 WS 域', ws.calls.install === 0)
  check('未就绪：install 不回落本机 IPC 面', ipc.calls.updateInstall.length === 0)

  controller.state.state = 'available'
  await controller.performClientInstall()
  check('未就绪：客户端显式本机意图不属回落，照走 IPC 面', ipc.calls.updateInstall.length === 1)
  check('未就绪：客户端意图不打 WS 域', ws.calls.install === 0)
}

{
  const { ipc, ws, controller } = mountRouteScenario({ remoteActive: false, upstreamReady: true }, baseSnapshot('idle', {}))
  const scope = effectScope()
  scope.run(() => {
    controller.subscribeProgress()
  })
  ws.fireProgress({ phase: 'downloading', progress: { percent: 42 } })
  check('WS progress 广播进状态机（downloading）', controller.state.state === 'downloading' && controller.state.percent === 42)
  ws.fireProgress({ phase: 'downloading', progress: { percent: 100 } })
  check('WS progress 终值 100 切 downloaded', controller.state.state === 'downloaded')
  ws.fireProgress({ phase: 'replacing', progress: { percent: 100 } })
  check('WS progress replacing 进状态机', controller.state.state === 'replacing')
  ws.fireProgress({ phase: 'restarting', progress: { percent: 100 } })
  check('WS progress restarting 进状态机', controller.state.state === 'restarting')

  ws.fireError(baseSnapshot('error', { error: { message: 'no auto update', errorCode: 'UPDATE_UNSUPPORTED_PLATFORM' } }))
  check('WS error 广播（unsupported 码）进状态机', controller.state.state === 'unsupported')
  ws.fireError(baseSnapshot('error', { error: { message: 'download corrupt' } }))
  check('WS error 广播（普通错误）进状态机', controller.state.state === 'error' && controller.state.errorMessage === 'download corrupt')

  controller.state.state = 'idle'
  controller.state.errorMessage = ''
  controller.state.percent = 0
  ipc.fireProgress({ stage: 'downloading', percent: 77 })
  check('WS 模式：本机 IPC 进度推送不误投状态机', controller.state.state === 'idle' && controller.state.percent === 0)
  ipc.fireError({ stage: 'downloading', message: 'local noise' })
  check('WS 模式：本机 IPC 错误推送不误投状态机', controller.state.state === 'idle' && controller.state.errorMessage === '')
  scope.stop()

  const legacy = createAppUpdateController({ ipc })
  const legacyScope = effectScope()
  legacyScope.run(() => {
    legacy.subscribeProgress()
  })
  ipc.fireProgress({ stage: 'downloading', percent: 55 })
  check('IPC 通道事件方向（单通道形态）进状态机', legacy.state.state === 'downloading' && legacy.state.percent === 55)
  ipc.fireError({ stage: 'downloading', message: 'ipc error path' })
  check('IPC 通道错误方向（单通道形态）进状态机', legacy.state.state === 'error' && legacy.state.errorMessage === 'ipc error path')
  legacyScope.stop()
}

{
  const downloaded = baseSnapshot('downloaded', {
    latestRelease: makeRelease('0.9.0'),
    preloadedVersion: '0.9.0',
  })
  const { ipc, ws, controller } = mountRouteScenario({ remoteActive: false, upstreamReady: true }, downloaded)
  const scope = effectScope()
  let timerCount = 0
  const origSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (...args) => {
    timerCount++
    return origSetTimeout(...args)
  }
  scope.run(() => {
    controller.initAutoCheck()
  })
  await new Promise((r) => origSetTimeout(r, 0))
  check('initAutoCheck 恢复即拉 status（一次）', ws.calls.getStatus === 1)
  check('initAutoCheck 快照接入 9 态状态机', controller.state.state === 'downloaded')
  check('autocheck 调度退役：initAutoCheck 零定时器', timerCount === 0)
  check('autocheck 宿主已迁 runtime：不再读 update:getSettings', ipc.calls.getUpdateSettings === 0)

  domHidden = false
  domWindow.document.dispatchEvent(new domWindow.Event('visibilitychange'))
  await new Promise((r) => origSetTimeout(r, 0))
  check('恢复可见即拉 status（visibilitychange）', ws.calls.getStatus === 2)

  domWindow.document.dispatchEvent(new domWindow.Event('visibilitychange'))
  await new Promise((r) => origSetTimeout(r, 0))
  check('可见性恢复逐事件拉取（阈值逻辑已删，无 7.5min 节流）', ws.calls.getStatus === 3)

  domWindow.dispatchEvent(new domWindow.Event('pageshow'))
  await new Promise((r) => origSetTimeout(r, 0))
  check('page show 事件拉一次 status', ws.calls.getStatus === 4)

  domHidden = true
  domWindow.document.dispatchEvent(new domWindow.Event('visibilitychange'))
  await new Promise((r) => origSetTimeout(r, 0))
  check('hidden 态可见性事件不拉 status', ws.calls.getStatus === 4)
  check('全程零定时器（无 30s 首查 / 15min 周期）', timerCount === 0)
  globalThis.setTimeout = origSetTimeout
  scope.stop()
}

check('autocheck 轴退役（源文件已删除）', !walk('packages/renderer/src/composables/features/settings').some((f) => f.includes('autocheck')))

finish()
process.exit(0)
