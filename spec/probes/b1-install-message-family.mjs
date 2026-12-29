import { register } from 'tsx/esm/api'
register()

import { register as registerHook } from 'node:module'
import { WebSocket } from 'ws'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, checkEq, finish } from './_assert.mjs'

const ELECTRON_STUB = `data:text/javascript;base64,${Buffer.from(`
const g = globalThis
export const app = {
  getVersion: () => g.__probeAppVersion ?? '1.0.0',
  isPackaged: true,
  quit: () => { g.__probeQuitCalls = (g.__probeQuitCalls ?? 0) + 1 },
}
export const ipcMain = {
  handle: (channel, fn) => { if (!g.__probeIpc) g.__probeIpc = new Map(); g.__probeIpc.set(channel, fn) },
}
export const shell = { openPath: async () => '' }
`).toString('base64')}`

const PRELOADED_STUB = `data:text/javascript;base64,${Buffer.from(`
const g = globalThis
export const readPreloadedUpdateRaw = async () => g.__probePreloaded ?? null
export const writePreloadedUpdate = () => {}
export const readPreloadedUpdate = async () => null
export const clearPreloadedUpdate = () => { g.__probePreloadedCleared = (g.__probePreloadedCleared ?? 0) + 1 }
`).toString('base64')}`

const PI_STUB = `data:text/javascript;base64,${Buffer.from(`
export const hasInstalledPi = () => false
export const resolveInstalledPiVersion = () => '0.0.0-probe-stub'
export const ensurePiRuntime = async (options = {}) => ({ path: '/tmp/probe-pi', executable: 'pi', version: options.version ?? '0.0.0-probe-stub', downloaded: true })
export const resolvePiHostTarget = () => ({ platform: 'probe-stub', arch: 'probe-stub' })
export const verifyPiCacheContent = () => true
export const isPiCacheValid = () => true
export const removeStalePiStaging = () => {}
export const prunePiRuntimeCache = () => {}
export const fetchPiRegistryMetadata = async () => { throw new Error('probe stub: no network') }
`).toString('base64')}`

const hookSource = `
const ELECTRON = ${JSON.stringify(ELECTRON_STUB)}
const MARKERS = ${JSON.stringify({
  '/apps/electron/main/update/preloaded-update.': PRELOADED_STUB,
  '/apps/electron/main/update/pi-runtime-cache.': PI_STUB,
})}
const ESM_FORCE = '/packages/session-delivery/src/'
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron') return { url: ELECTRON, format: 'module', shortCircuit: true }
  const resolved = await nextResolve(specifier, context)
  const url = typeof resolved.url === 'string' ? resolved.url : ''
  if (url.startsWith('data:')) return resolved
  if (url.includes('node_modules/electron/')) return { url: ELECTRON, format: 'module', shortCircuit: true }
  for (const [marker, stub] of Object.entries(MARKERS)) {
    if (url.includes(marker)) return { url: stub, format: 'module', shortCircuit: true }
  }
  if (url.includes(ESM_FORCE) && url.endsWith('.ts')) return { ...resolved, format: 'module' }
  return resolved
}
export async function load(url, context, nextLoad) {
  if (url.includes(ESM_FORCE) && url.endsWith('.ts')) {
    return nextLoad(url, { ...context, format: 'module' })
  }
  return nextLoad(url, context)
}
`
registerHook(`data:text/javascript;base64,${Buffer.from(hookSource).toString('base64')}`, import.meta.url)

const TOKEN = 'probe-token'
const dataDir = mkdtempSync(join(tmpdir(), 'taiji-b1-install-family-'))
process.env.TAIJI_AGENT_DATA_DIR = dataDir
const updateDir = join(dataDir, 'update')
mkdirSync(updateDir, { recursive: true })

const { createB1UpdateBridge } = await import('../../packages/runtime/src/services/update/b1-bridge.ts')
const { createUpdateOrchestrator } = await import('../../packages/runtime/src/services/update/orchestrator.ts')
const { createUpdateState } = await import('../../packages/runtime/src/services/update/state/update-state.ts')
const { RuntimeServer } = await import('../../packages/runtime/src/transport/server.ts')
const shared = await import('../../packages/shared/src/index.ts')
const b1 = await import('../../apps/electron/main/update/b1-ipc.ts')
const { registerUpdateHandlers } = await import('../../apps/electron/main/gateway/update-handlers.ts')
const { writeProxyConfig } = await import('../../apps/electron/main/update/proxy-config.ts')
const { getUpdateResultFile } = await import('../../apps/electron/main/update/constants.ts')

const S2_RELEASE = {
  version: '2.0.0',
  tagName: 'v2.0.0',
  releaseNotes: '',
  publishedAt: '2026-01-01T00:00:00Z',
  htmlUrl: 'https://github.com/zhushanwen321/tai-ji/releases/tag/v2.0.0',
  assets: {
    macArm64Dmg: {
      name: 'TaiJi-2.0.0-mac-arm64.dmg',
      downloadUrl: 'https://github.com/zhushanwen321/tai-ji/releases/download/v2.0.0/TaiJi-2.0.0-mac-arm64.dmg',
      size: 12,
      sha256: 'b'.repeat(64),
    },
  },
}
const PI_ONLY_RELEASE = {
  ...S2_RELEASE,
  version: '1.0.0',
  compat: {
    schemaVersion: 1,
    canonicalVersion: 1,
    generatedBy: 'probe',
    fromRange: 12,
    piVersion: '9.9.9',
    entries: [{
      fromVersion: '1.0.0',
      decision: 'compatible',
      reasons: [],
      fastPath: true,
      faces: [],
      reportHash: 'c'.repeat(64),
      chain: [],
    }],
  },
}

const artifactPath = join(updateDir, 'TaiJi-2.0.0-mac-arm64.dmg')
const artifactBytes = Buffer.alloc(12, 7)
writeFileSync(artifactPath, artifactBytes)
writeFileSync(join(updateDir, 'preloaded-update.json'), JSON.stringify({
  version: '2.0.0',
  assetName: 'TaiJi-2.0.0-mac-arm64.dmg',
  filePath: artifactPath,
  downloadedAt: '2026-01-01T00:00:00Z',
  size: artifactBytes.length,
  sha256: createHash('sha256').update(artifactBytes).digest('hex'),
  release: S2_RELEASE,
}))

const toMainFrames = []
const toRuntimeFrames = []
const runtimeListeners = new Set()
const disconnectListeners = new Set()
let mainDispatchEnabled = true
const driftVerdicts = []
const channel = {
  connected: () => true,
  send: (frame) => { toMainFrames.push(frame); if (mainDispatchEnabled) dispatchToMain(frame) },
  onMessage: (listener) => { runtimeListeners.add(listener) },
  onDisconnect: (listener) => { disconnectListeners.add(listener) },
}
function dispatchToMain(frame) {
  const verdict = b1.acceptB1RuntimeFrame(frame)
  if (verdict !== 'accepted') driftVerdicts.push(verdict)
}
const fakeChild = {
  exitCode: null,
  signalCode: null,
  connected: true,
  send(frame) {
    toRuntimeFrames.push(frame)
    for (const listener of [...runtimeListeners]) listener(frame)
    return true
  },
}
b1.setB1RuntimeChannel(fakeChild)

const mainEvents = []
const fakeWindow = { isDestroyed: () => false, webContents: { send: (event, payload) => { mainEvents.push({ event, payload }) } } }
const installCalls = []
const mainOrchestrator = {
  installUpdate: async (release, filePath, onProgress) => {
    installCalls.push({ release, filePath, onProgress })
    return { triggerRestart: false }
  },
}
registerUpdateHandlers({
  getMainWindow: () => fakeWindow,
  updateOrchestrator: mainOrchestrator,
  runtime: { restartForConfigChange: async () => 1 },
})

const checkerCalls = []
const CHECK_RELEASE = {
  version: '3.0.0',
  tagName: 'v3.0.0',
  releaseNotes: '',
  publishedAt: '2026-02-01T00:00:00Z',
  htmlUrl: 'https://github.com/zhushanwen321/tai-ji/releases/tag/v3.0.0',
  assets: {},
}
const fakeChecker = {
  checkForLatestRelease: async (_currentVersion, opts) => {
    checkerCalls.push(opts)
    return CHECK_RELEASE
  },
  getRateLimitedUntil: () => 0,
}

const state = createUpdateState({ currentVersion: '1.0.0', updateDir })
const bridge = createB1UpdateBridge({ channel })
const orchestrator = createUpdateOrchestrator({ currentVersion: '1.0.0', state, bridge, checker: fakeChecker, updateDir })
bridge.start()

const emptyConfigService = {
  listProviders: () => [],
  getScopedModels: () => [],
  isModelsStoreCorrupted: () => false,
  isInstancesStoreCorrupted: () => false,
  getDefaultModel: () => undefined,
  loadSkills: () => [],
  loadAgents: () => [],
  getSkillPathScopes: () => ({ projectPaths: [], globalPaths: [] }),
  getAgentPathScopes: () => ({ projectPaths: [], globalPaths: [] }),
  getExtensionPathScopes: () => ({ projectPaths: [], globalPaths: [] }),
  getSystemPromptConfig: () => ({ config: { version: 1, replace: { enabled: false, prompt: '' }, append: { enabled: false, prompt: '' } }, corrupted: false }),
  getTerminalConfig: () => ({ config: { version: 1, shell: '/bin/zsh', shellArgs: [], fontSize: 12, fontFamily: '', scrollback: 100 }, corrupted: false }),
  getQuotaCallRefreshConfig: () => ({ config: { threshold: 50 }, corrupted: false }),
}
const server = new RuntimeServer(0, dataDir, TOKEN)
server.setServices(
  { setOnSessionDestroyed: () => {}, setOnPlanAborted: () => {}, destroyAll: () => {}, listPersistedSessions: () => [] },
  emptyConfigService,
  { aggregateModelsWithScoped: () => [], attachSupportedLevels: (models) => models },
  {},
)
server.attachUpdateOrchestrator({ orchestrator, state })

function connectClient(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  const frames = []
  const waiters = new Set()
  ws.on('message', (data) => {
    const frame = JSON.parse(String(data))
    frames.push(frame)
    for (const w of [...waiters]) {
      if (w.match(frame)) {
        waiters.delete(w)
        w.resolve(frame)
      }
    }
  })
  return new Promise((resolve, reject) => {
    ws.on('error', reject)
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', payload: { token: TOKEN } }))
      resolve({
        ws,
        frames,
        send(type, payload = {}, id = `id-${frames.length}`) {
          ws.send(JSON.stringify({ type, id, payload }))
          return id
        },
        waitFor(match, timeoutLabel) {
          const existing = frames.find(match)
          if (existing) return Promise.resolve(existing)
          return new Promise((res, rej) => {
            const w = { match, resolve: res }
            waiters.add(w)
            setTimeout(() => {
              if (waiters.delete(w)) rej(new Error(`${timeoutLabel}（等待超时，已收帧型：${[...new Set(frames.map((f) => f.type))].join(', ')}）`))
            }, 5000)
          })
        },
        close: () => { ws.terminate(); return Promise.resolve() },
      })
    })
  })
}

function framesOfType(list, type) {
  return list.filter((frame) => frame.type === type)
}
function toErrorPhase() {
  state.transition('installDone')
  state.transition('checkStart')
  state.transition('checkFailed')
}

let client
try {
  await server.start()
  const port = server.listeningPort
  check('RuntimeServer 随机端口 listen 就绪', Number.isInteger(port) && port > 0)
  client = await connectClient(port)
  const ack = await client.waitFor((f) => f.type === 'auth.result' && f.payload.ok, 'auth 握手')
  checkEq('WS 客户端 auth 握手通过', ack.payload.ok, true)

  const ipc = globalThis.__probeIpc
  check('update:* IPC 受理器已注册（check/download/install）', ipc instanceof Map && ipc.has(shared.UPDATE_CHECK) && ipc.has(shared.UPDATE_DOWNLOAD) && ipc.has(shared.UPDATE_INSTALL))

  checkEq('消息族受理正：进度帧 → accepted', b1.acceptB1RuntimeFrame({ type: shared.B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 5 } }), 'accepted')
  checkEq('消息族受理反：check 请求帧自 runtime 到达 → direction-drift', b1.acceptB1RuntimeFrame({ type: shared.B1_UPDATE_CHECK_REQUEST_TYPE }), 'direction-drift')
  checkEq('消息族受理反：非 B1 帧 → ignored', b1.acceptB1RuntimeFrame({ type: 'not-b1-frame' }), 'ignored')

  writeProxyConfig({ mode: 'manual', httpProxy: 'http://127.0.0.1:8888', httpsProxy: 'http://127.0.0.1:8888' })
  const checkPending = ipc.get(shared.UPDATE_CHECK)({}, {})
  const checkReq = toRuntimeFrames.filter((f) => f.type === shared.B1_UPDATE_CHECK_REQUEST_TYPE).at(-1)
  checkEq('check 委托请求帧携带 main 解析的 proxyUrl', checkReq && checkReq.proxyUrl, 'http://127.0.0.1:8888')
  const checkReply = await checkPending
  checkEq('check 回帧解析 checkResult.info', checkReply.info && checkReply.info.version, '3.0.0')
  checkEq('check 回帧 rateLimited 透传', checkReply.rateLimited, false)
  checkEq('checker 被调 1 次', checkerCalls.length, 1)
  checkEq('proxyUrl 注入 runtime 检查链 options（覆盖内部读取）', checkerCalls[0] && checkerCalls[0].proxyUrl, 'http://127.0.0.1:8888')

  writeProxyConfig({ mode: 'disabled' })
  const checkPending2 = ipc.get(shared.UPDATE_CHECK)({}, {})
  const checkReq2 = toRuntimeFrames.filter((f) => f.type === shared.B1_UPDATE_CHECK_REQUEST_TYPE).at(-1)
  check('无代理 → 委托帧不携带 proxyUrl 字段', Boolean(checkReq2) && !('proxyUrl' in checkReq2))
  await checkPending2
  checkEq('checker 被调 2 次', checkerCalls.length, 2)
  checkEq('无代理 → runtime 检查链 options.proxyUrl 为 undefined', checkerCalls[1] && checkerCalls[1].proxyUrl, undefined)

  await state.refreshFromDisk()
  checkEq('磁盘 preloaded 事实 → 状态机 downloaded', state.getSnapshot().phase, 'downloaded')
  globalThis.__probePreloaded = { release: S2_RELEASE, filePath: artifactPath }
  const settled = await orchestrator.install()
  checkEq('执行器调用 1 次', installCalls.length, 1)
  checkEq('执行器入参 release.version（preloaded 权威源）', installCalls[0] && installCalls[0].release.version, '2.0.0')
  checkEq('执行器入参 filePath 取 preloaded 登记', installCalls[0] && installCalls[0].filePath, artifactPath)
  check('执行器入参 onProgress 为回调', typeof (installCalls[0] && installCalls[0].onProgress) === 'function')
  const accepted = framesOfType(toRuntimeFrames, shared.B1_UPDATE_INSTALL_ACCEPTED_TYPE)[0]
  checkEq('受理凭据帧 accepted=true', accepted && accepted.accepted, true)
  checkEq('受理凭据帧 piOnly=false', accepted && accepted.piOnly, false)
  checkEq('三态收终①回执帧即收终 kind=receipt', settled.kind, 'receipt')
  checkEq('三态收终①回执帧即收终 outcome=success', settled.outcome, 'success')
  checkEq('收终 resultRef.kind=update-result-json', settled.resultRef && settled.resultRef.kind, 'update-result-json')
  checkEq('收终 resultRef.path=update-result 磁盘 SSOT', settled.resultRef && settled.resultRef.path, getUpdateResultFile())
  checkEq('app 升级支 triggerRestart=false 时无 quit 调用', globalThis.__probeQuitCalls ?? 0, 0)
  check('成功收终不广播 update.error（UI 跟随事实）', !client.frames.some((f) => f.type === 'update.error'))

  globalThis.__probePreloaded = { release: PI_ONLY_RELEASE, filePath: artifactPath }
  toErrorPhase()
  const settledPi = await orchestrator.install()
  const acceptedPi = framesOfType(toRuntimeFrames, shared.B1_UPDATE_INSTALL_ACCEPTED_TYPE).at(-1)
  const resultPi = framesOfType(toRuntimeFrames, shared.B1_UPDATE_RESULT_TYPE).filter((f) => f.action === 'install').at(-1)
  checkEq('pi-only 受理凭据 piOnly=true', acceptedPi && acceptedPi.piOnly, true)
  checkEq('pi-only 结果帧 resultRef.kind=preloaded-json', resultPi && resultPi.resultRef && resultPi.resultRef.kind, 'preloaded-json')
  checkEq('pi-only 不走换装执行器（installUpdate 不加调）', installCalls.length, 1)
  checkEq('pi-only 换 pi 不重启（无 quit 调用）', globalThis.__probeQuitCalls ?? 0, 0)
  checkEq('pi-only 收终 kind=receipt', settledPi.kind, 'receipt')
  checkEq('pi-only 收终 outcome=success', settledPi.outcome, 'success')

  const dlError = await ipc.get(shared.UPDATE_DOWNLOAD)({}, { version: '' }).then(() => null, (e) => e)
  checkEq('非法帧 fail-visible：显式错误回执 message', dlError && dlError.message, 'malformed b1.update.download request (version missing)')
  checkEq('非法帧 fail-visible：stage=downloading', dlError && dlError.stage, 'downloading')
  const dlReceipt = framesOfType(toMainFrames, shared.B1_UPDATE_RESULT_TYPE).filter((f) => f.action === 'download').at(-1)
  checkEq('显式失败回执帧回 runtime（不静默吞）', dlReceipt && dlReceipt.outcome, 'failure')

  globalThis.__probePreloaded = null
  toErrorPhase()
  const settledFail = await orchestrator.install()
  checkEq('install 失败收终 kind=receipt', settledFail.kind, 'receipt')
  checkEq('install 失败收终 outcome=failure', settledFail.outcome, 'failure')
  checkEq('失败回执 error.message 透出', settledFail.error && settledFail.error.message, 'No preloaded update available')
  const errFrame = await client.waitFor((f) => f.type === 'update.error', 'update.error 广播')
  checkEq('失败回执 → runtime 广播客户端（update.error）', errFrame.payload.phase, 'error')
  checkEq('广播 error.message 与回执同源', errFrame.payload.error && errFrame.payload.error.message, 'No preloaded update available')

  mainDispatchEnabled = false
  const pendingDisc = orchestrator.install()
  check('断连收终：install 请求帧已出（事件驱动）', toMainFrames.some((f) => f.type === shared.B1_UPDATE_INSTALL_REQUEST_TYPE))
  for (const listener of [...disconnectListeners]) listener()
  const settledDisc = await pendingDisc
  checkEq('三态收终②断连信号 kind=disconnected', settledDisc.kind, 'disconnected')
  checkEq('三态收终②无磁盘失败 outcome=restarting', settledDisc.outcome, 'restarting')

  state.transition('installDone')
  toErrorPhase()
  const pendingDisk = orchestrator.install()
  state.setError({ message: 'disk full terminal', errorCode: 'UPDATE_DISK_SPACE' })
  const settledDisk = await pendingDisk
  checkEq('三态收终③磁盘终态 kind=disk', settledDisk.kind, 'disk')
  checkEq('三态收终③磁盘终态 error.errorCode 透出', settledDisk.error && settledDisk.error.errorCode, 'UPDATE_DISK_SPACE')

  checkEq('消息族受理无方向漂移误判', driftVerdicts.length, 0)
  checkEq('全程无 quit 调用（pi-only + triggerRestart=false 场景集）', globalThis.__probeQuitCalls ?? 0, 0)
  finish()
} finally {
  mainDispatchEnabled = true
  await Promise.allSettled([client?.close()])
  await server.stop().catch(() => {})
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
process.exit(0)
