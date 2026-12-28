// C-B1-1 探针：WS RPC 门面集成（in-process 真 RuntimeServer + 两个模拟 WS 客户端，node 直跑）。
//
// 覆盖（spec/tests.mjs C-B1-1 + layers.mjs l2-update-rpc goal）：
//   1. 双端平级：桌面 renderer 与移动端是直连 runtime WS 的平级独立客户端（server.ts 平级
//      注释契约）——两个客户端各自发 update.status 均独立获得 reply 快照
//   2. 广播全员同见：任一客户端触发 check 后 progress 广播帧到达全部已连接客户端
//      （mock state 事件环确定性触发，与 status 快照下载中阶段同源推进）
//   3. error 广播：后台失败收终（mock emitError + 快照切 error 态）→ update.error 全员帧
//   4. download 受理即返：accepted 凭据即时回执，下载体后台 pending 不阻塞 reply
//   5. 未知 update 方法名：路由 miss 落 settings 兜底 unknown_type error 帧，server 不崩
//      （后续 update.status 仍可达）
//
// 确定性：RuntimeServer listen(0) 随机端口自建自关（stop）；客户端帧等待全部事件驱动
// （onMessage 推进 waiter，零真实墙钟轮询）；mkdtemp 自建自清理；mock orchestrator/state
// 经 attachUpdateOrchestrator 注入（生产同款接线，l2-update-rpc）。
//
// loader hook（data: URL 内联注册）：session-delivery 包 package.json 无 type 字段，tsx
// 对其 .ts 源判 CJS 后 require('./x.js') 无 .ts 映射必炸——hook 把该包源文件强制 ESM 格式
// （仅探针进程内生效，不触包定义）。
import { register } from 'tsx/esm/api'
register()

import { register as registerHook } from 'node:module'
const hookSource = `
const MARKER = '/packages/session-delivery/src/'
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context)
  if (typeof resolved.url === 'string' && resolved.url.includes(MARKER) && resolved.url.endsWith('.ts')) {
    return { ...resolved, format: 'module' }
  }
  return resolved
}
export async function load(url, context, nextLoad) {
  if (url.includes(MARKER) && url.endsWith('.ts')) {
    return nextLoad(url, { ...context, format: 'module' })
  }
  return nextLoad(url, context)
}
`
registerHook(`data:text/javascript;base64,${Buffer.from(hookSource).toString('base64')}`, import.meta.url)

import { WebSocket } from 'ws'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, checkEq, finish } from './_assert.mjs'

const { RuntimeServer } = await import('../../packages/runtime/src/transport/server.ts')

const TOKEN = 'probe-token'
const dataDir = mkdtempSync(join(tmpdir(), 'taiji-update-rpc-facade-'))
// C-proc-26：脚本起 runtime 必须显式注入数据目录（tmp 隔离；在 import server.ts 后、
// setServices 前注入即可——getDataDir 的调用点全部在运行时，不在模块顶层）
process.env.TAIJI_AGENT_DATA_DIR = dataDir

// ── mock orchestrator/state（UpdateOrchestratorApi / UpdateStateApi 契约形状）────────
const releaseSnapshot = {
  currentVersion: '1.2.3',
  latestRelease: {
    version: '2.0.0',
    tagName: 'v2.0.0',
    releaseNotes: '',
    publishedAt: '2026-01-01T00:00:00Z',
    htmlUrl: 'https://example.test/release',
    assets: {},
  },
  preloadedVersion: null,
  rateLimited: false,
  phase: 'available',
  error: null,
}
const errorSnapshot = {
  ...releaseSnapshot,
  phase: 'error',
  error: { message: 'mock check failed mid-flight', errorCode: 'UPDATE_CHECK_FAILED' },
}
let currentSnap = releaseSnapshot

const progressListeners = new Set()
const errorListeners = new Set()
const mockState = {
  onProgress: (listener) => {
    progressListeners.add(listener)
    return () => progressListeners.delete(listener)
  },
  onError: (listener) => {
    errorListeners.add(listener)
    return () => errorListeners.delete(listener)
  },
}
const emitProgress = (frame) => {
  for (const listener of [...progressListeners]) listener(frame)
}
const emitError = (errorInfo) => {
  for (const listener of [...errorListeners]) listener(errorInfo)
}

const mockOrchestrator = {
  getSnapshot: () => currentSnap,
  refreshFromDisk: async () => {},
  checkOutcome: async () => ({ latestRelease: releaseSnapshot.latestRelease, rateLimited: false }),
  check: async () => {
    emitProgress({ phase: 'downloading', progress: { percent: 42, bytes: 4200 } })
    return { latestRelease: releaseSnapshot.latestRelease, rateLimited: false }
  },
  download: () => new Promise(() => {}),
  silentDownload: async () => {},
  install: async () => ({ kind: 'receipt', outcome: 'success', resultRef: null }),
}

// ── 模拟 WS 客户端（平级双端）：事件驱动帧收集 + waiter 匹配，零墙钟轮询 ────────────────
function connectClient(port, label) {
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
  const client = {
    ws,
    label,
    frames,
    send(type, payload = {}, id = `id-${label}-${frames.length}`) {
      ws.send(JSON.stringify({ type, id, payload }))
      return id
    },
    waitFor(match, timeoutLabel) {
      const existing = frames.find(match)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const w = { match, resolve }
        waiters.add(w)
        setTimeout(() => {
          if (waiters.delete(w)) reject(new Error(`${timeoutLabel}（等待超时，已收帧型：${[...new Set(frames.map((f) => f.type))].join(', ')}）`))
        }, 5000)
      })
    },
    async waitAuth() {
      const ack = await this.waitFor((f) => f.type === 'auth.result' && f.payload.ok, `${label} auth 握手`)
      return ack
    },
    close() {
      return new Promise((resolve) => ws.close(() => resolve()))
    },
  }
  return new Promise((resolve, reject) => {
    ws.on('error', reject)
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', payload: { token: TOKEN } }))
      resolve(client)
    })
  })
}

const server = new RuntimeServer(0, dataDir, TOKEN)
// sendInitialState（auth 成功后 8 段 descriptor 首推）的最小空域 mock：探针断言对象是
// update 域帧，initial state 各段给空域安全值让首推静默零发送（只观帧面干净，非断言面）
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
server.setServices(
  { setOnSessionDestroyed: () => {}, setOnPlanAborted: () => {}, destroyAll: () => {}, listPersistedSessions: () => [] },
  emptyConfigService,
  { aggregateModelsWithScoped: () => [], attachSupportedLevels: (models) => models },
  {},
)
let clientA
let clientB
try {
  await server.start()
  const port = server.listeningPort
  check('RuntimeServer 随机端口 listen 就绪', Number.isInteger(port) && port > 0)
  server.attachUpdateOrchestrator({ orchestrator: mockOrchestrator, state: mockState })

  clientA = await connectClient(port, 'A')
  clientB = await connectClient(port, 'B')
  const ackA = await clientA.waitAuth()
  const ackB = await clientB.waitAuth()
  checkEq('双端平级客户端各自 auth 握手通过', ackA.payload.ok && ackB.payload.ok, true)

  // ── 场景段 1：双端平级 status RPC（各自独立 reply）──
  const statusSnap = currentSnap
  clientA.send('update.status')
  const replyA = await clientA.waitFor((f) => f.type === 'update.status', 'A update.status reply')
  clientB.send('update.status')
  const replyB = await clientB.waitFor((f) => f.type === 'update.status', 'B update.status reply')
  checkEq('A update.status reply 快照（currentVersion）', replyA.payload.currentVersion, statusSnap.currentVersion)
  checkEq('B update.status reply 快照（phase 平级同见）', replyB.payload.phase, statusSnap.phase)
  check('双端各自独立获得 reply（非共享单帧）', replyA !== replyB)

  // ── 场景段 2：check 触发 → progress 广播到达全部客户端（确定性 mock 事件注入）──
  clientA.send('update.check')
  const progressA = await clientA.waitFor((f) => f.type === 'update.progress', 'A update.progress 广播')
  const progressB = await clientB.waitFor((f) => f.type === 'update.progress', 'B update.progress 广播')
  checkEq('progress 广播 payload 同源（percent）', progressA.payload.progress.percent, 42)
  checkEq('progress 广播双端同帧', progressB.payload.progress.percent, progressA.payload.progress.percent)
  const checkReply = await clientA.waitFor((f) => f.type === 'update.check', 'A update.check reply')
  checkEq('check reply 快照 phase', checkReply.payload.phase, 'available')
  check('error 广播零误发（progress 阶段）', !clientA.frames.some((f) => f.type === 'update.error') && !clientB.frames.some((f) => f.type === 'update.error'))

  // ── 场景段 3：后台失败收终 → error 广播全员（onError 边沿重读快照）──
  currentSnap = errorSnapshot
  emitError(errorSnapshot.error)
  const errorA = await clientA.waitFor((f) => f.type === 'update.error', 'A update.error 广播')
  const errorB = await clientB.waitFor((f) => f.type === 'update.error', 'B update.error 广播')
  checkEq('error 广播 payload phase', errorA.payload.phase, 'error')
  checkEq('error 广播双端同帧', errorB.payload.error.errorCode, errorA.payload.error.errorCode)

  // ── 场景段 4：download 受理即返（下载体 pending 不阻塞凭据回执）──
  clientA.send('update.download')
  const downloadReply = await clientA.waitFor((f) => f.type === 'update.download', 'A update.download 受理凭据')
  checkEq('download 受理凭据 accepted', downloadReply.payload.accepted, true)
  checkEq('download 受理凭据 version 取快照目标', downloadReply.payload.version, '2.0.0')

  // ── 场景段 5：未知 update 方法名 → unknown_type error 帧，server 不崩 ──
  clientA.send('update.nonsense')
  const unknownErr = await clientA.waitFor((f) => f.type === 'error' && f.payload.code === 'unknown_type', 'unknown_type error 帧')
  check('未知方法名回 error envelope', Boolean(unknownErr.id))
  clientB.send('update.status', {}, 'id-B-after-fail')
  const afterFail = await clientB.waitFor((f) => f.type === 'update.status' && f.id === 'id-B-after-fail', '未知方法后 server 存活')
  checkEq('未知方法名不崩 server（后续 status 仍可达）', afterFail.payload.phase, errorSnapshot.phase)

  finish()
} finally {
  await Promise.allSettled([clientA?.close(), clientB?.close()])
  await server.stop().catch(() => {})
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
// undici 全局 keep-alive 连接的 keepAliveTimeout（4s）会拖住进程退出，探针收尾显式退出
process.exit(0)
